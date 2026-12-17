// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

import { TileCacheAbortedError, TileCacheOverloadError } from '../engine/tile-cache.service.js';
import { REPORT_LABEL_KEYS } from './report-request.js';
import { WhatsHereReportService } from './whats-here-report.service.js';

const AREA = 'b'.repeat(32);
const PUBLIC_ITEM = '11111111-2222-4333-8444-555555555555';
const PRIVATE_ITEM = '99999999-2222-4333-8444-555555555555';
const labels = Object.fromEntries(REPORT_LABEL_KEYS.map((k) => [k, k]));

const layerData = {
  version: 3,
  layers: [
    {
      id: 'parcels',
      geometryType: 'polygon',
      editingPolicy: 'own-rows-only',
      fields: [
        { name: 'value', label: 'Assessed value', type: 'number' },
        { name: 'units', label: 'Units', type: 'number' },
        { name: 'value2', label: 'Second value', type: 'number' },
        { name: 'code', type: 'number', domain: { type: 'coded-value', values: [] } },
        {
          name: 'zone',
          label: 'Zoning',
          domain: { type: 'coded-value', values: [{ code: 'R1', label: 'Residential' }] },
        },
      ],
    },
  ],
};

function setup() {
  const areas = {
    touch: jest.fn(async (id: string) => id),
    resolve: jest.fn(async (id: string) => ({ id })),
  };
  const prisma = {
    areaOfInterest: { findFirst: jest.fn(async () => ({ squareMeters: 40_468.564224 })) },
    item: {
      findFirst: jest.fn(async ({ where }: { where: { id: string; access?: string } }) =>
        where.id === PUBLIC_ITEM && where.access === 'public'
          ? { id: PUBLIC_ITEM, data: layerData, publicGeoBoundaryId: null }
          : null,
      ),
    },
  };
  const items = {
    get: jest.fn(async (_u: unknown, id: string) => {
      if (id !== PUBLIC_ITEM) throw new NotFoundException();
      return { id, type: 'data_layer', data: layerData, shares: [] };
    }),
  };
  const sharing = {
    featureScopeFor: jest.fn(async () => ({ geoLimit: { type: 'Polygon' }, rowScope: 'own', userId: 'u1' })),
  };
  const v3 = {
    aggregateFeatures: jest.fn(async (_i: string, _l: string, args: { groupBy?: string[]; areaOfInterestId?: string }): Promise<unknown> =>
      args.groupBy
        ? {
            truncated: false,
            groups: [
              { key: { zone: null }, values: { count: 1, measure: 100 } },
              { key: { zone: 'R1' }, values: { count: 2, measure: 900 } },
            ],
          }
        : { truncated: false, groups: [{ key: {}, values: { count: 3, measure: 1000 } }] },
    ),
  };
  const reports = {
    pdf: jest.fn(async (html: string, _page?: unknown, _opts?: unknown) => Buffer.from(html)),
  };
  const svc = new WhatsHereReportService(
    areas as never,
    prisma as never,
    items as never,
    sharing as never,
    v3 as never,
    reports as never,
  );
  return { svc, v3, sharing, reports, areas };
}

const body = (itemId: string) => ({
  areaId: AREA,
  layers: [{ itemId, layerKey: 'parcels', title: 'Parcels', breakdownField: 'zone' }],
  areaUnit: 'acres',
  lengthUnit: 'feet',
  labels,
});

describe('WhatsHereReportService (#796)', () => {
  it('reads a signed-in caller with their own geo limit and row scope', async () => {
    const { svc, v3, sharing } = setup();
    const user = { id: 'u1' } as never;
    const { pdf } = await svc.pdf(user, body(PUBLIC_ITEM));
    expect(sharing.featureScopeFor).toHaveBeenCalledWith(user, expect.anything(), [], {
      action: 'read',
      layerPolicy: 'own-rows-only',
    });
    expect(v3.aggregateFeatures).toHaveBeenCalledWith(PUBLIC_ITEM, 'parcels', {
      aggs: [
        { op: 'count', as: 'count' },
        { op: 'area', as: 'measure' },
      ],
      areaOfInterestId: AREA,
      geoLimit: { type: 'Polygon' },
      ownRowsOnly: { userId: 'u1' },
    });
    const html = pdf.toString();
    // Coded values print as their labels, largest share first.
    expect(html.indexOf('Residential')).toBeLessThan(html.indexOf('<em>noValue</em>'));
    expect(html).toContain('Parcels · breakdownBy Zoning');
  });

  it('adds up only plain number fields still on the layer', async () => {
    const { svc, v3 } = setup();
    await svc.pdf({ id: 'u1' } as never, {
      ...body(PUBLIC_ITEM),
      layers: [
        { itemId: PUBLIC_ITEM, layerKey: 'parcels', title: 'Parcels', sumFields: ['value', 'code', 'gone'] },
      ],
    });
    expect(v3.aggregateFeatures.mock.calls[0]![2]).toMatchObject({
      aggs: [
        { op: 'count', as: 'count' },
        { op: 'area', as: 'measure' },
        { op: 'sum', field: 'value', as: 'fig_0' },
      ],
    });
  });

  it('puts the added-up figures in the travel-time band table, without a breakdown (#1739)', async () => {
    const { svc, v3 } = setup();
    const band = (c: string) => c.repeat(32);
    v3.aggregateFeatures.mockImplementation(async (_i: string, _l: string, args: { areaOfInterestId?: string }) => ({
      truncated: false,
      groups: [
        {
          key: {},
          values: {
            count: args.areaOfInterestId === band('d') ? 9 : 3,
            measure: 1000,
            fig_0: args.areaOfInterestId === band('d') ? 777 : 111,
          },
        },
      ],
    }));
    const { pdf } = await svc.pdf({ id: 'u1' } as never, {
      ...body(PUBLIC_ITEM),
      labels: { ...labels, totalOf: 'Total {label}' },
      layers: [
        {
          itemId: PUBLIC_ITEM,
          layerKey: 'parcels',
          title: 'Parcels',
          sumFields: ['value'],
          breakdownField: 'zone',
        },
      ],
      bands: [
        { from: 0, to: 5, areaId: band('c') },
        { from: 5, to: 10, areaId: band('e') },
      ],
      bandsTotal: { areaId: band('d'), minutes: 10 },
    });
    const html = pdf.toString();
    const bands = html.slice(html.indexOf('bandsTime</h2>'));
    expect(bands).toContain('<th class="n">Total Assessed value</th>');
    expect(bands).toContain('<td class="n">111</td>');
    // The total row is read on the whole area, not added from the bands.
    expect(bands).toContain('<strong>777</strong>');
    // The bands are read with the same figures but never grouped.
    const bandCalls = v3.aggregateFeatures.mock.calls.filter(
      (c) => c[2].areaOfInterestId !== AREA,
    );
    expect(bandCalls.length).toBe(3);
    for (const c of bandCalls) {
      expect((c[2] as { groupBy?: unknown }).groupBy).toBeUndefined();
      expect(c[2]).toMatchObject({ aggs: expect.arrayContaining([{ op: 'sum', field: 'value', as: 'fig_0' }]) });
    }
  });

  it('asks for the average, minimum and maximum an author chose, weighted and counted (#853)', async () => {
    const { svc, v3 } = setup();
    await svc.pdf({ id: 'u1' } as never, {
      ...body(PUBLIC_ITEM),
      layers: [
        {
          itemId: PUBLIC_ITEM,
          layerKey: 'parcels',
          title: 'Parcels',
          sumFields: ['value'],
          fields: [{ name: 'value', stats: ['average', 'min', 'max'], weightBy: 'units' }],
        },
      ],
    });
    expect(v3.aggregateFeatures.mock.calls[0]![2]).toMatchObject({
      aggs: [
        { op: 'count', as: 'count' },
        { op: 'area', as: 'measure' },
        { op: 'wavg', field: 'value', weight: 'units', as: 'fig_0' },
        { op: 'countValues', field: 'value', as: 'n_0' },
        { op: 'min', field: 'value', as: 'fig_1' },
        { op: 'max', field: 'value', as: 'fig_2' },
      ],
    });
  });

  it('splits a long list of figures into requests the engine accepts (#853)', async () => {
    const { svc, v3 } = setup();
    await svc.pdf({ id: 'u1' } as never, {
      ...body(PUBLIC_ITEM),
      layers: [
        {
          itemId: PUBLIC_ITEM,
          layerKey: 'parcels',
          title: 'Parcels',
          sumFields: ['value', 'units', 'value2'],
          fields: ['value', 'units', 'value2'].map((name) => ({
            name,
            stats: ['total', 'average', 'min', 'max'] as const,
          })),
        },
      ],
    });
    const calls = v3.aggregateFeatures.mock.calls.map(
      (c) => (c[2] as { aggs: Array<{ op: string; as: string }> }).aggs,
    );
    // count, area, 12 figures and 3 counts behind the averages.
    expect(calls.length).toBeGreaterThan(1);
    for (const aggs of calls) {
      expect(aggs.length).toBeLessThanOrEqual(8);
      expect(aggs[0]).toMatchObject({ op: 'count', as: 'count' });
    }
    const all = calls.flatMap((a) => a.slice(1));
    expect(all.filter((a) => a.as.startsWith('fig_'))).toHaveLength(12);
    expect(all.filter((a) => a.as.startsWith('n_'))).toHaveLength(3);
  });

  it('scales amounts to the part inside and area-weights rates, only for marked polygon fields (#862)', async () => {
    const { svc, v3 } = setup();
    await svc.pdf({ id: 'u1' } as never, {
      ...body(PUBLIC_ITEM),
      layers: [
        {
          itemId: PUBLIC_ITEM,
          layerKey: 'parcels',
          title: 'Parcels',
          countPart: 'inside',
          sumFields: ['value', 'units'],
          fields: [
            { name: 'value', amount: true },
            { name: 'units', stats: ['average'] },
          ],
        },
      ],
    });
    expect(v3.aggregateFeatures.mock.calls[0]![2]).toMatchObject({
      aggs: [
        { op: 'count', as: 'count' },
        { op: 'area', as: 'measure' },
        { op: 'areaWhole', as: 'areaWhole' },
        { op: 'sumInside', field: 'value', as: 'fig_0' },
        { op: 'avgInside', field: 'units', as: 'fig_1' },
        { op: 'countValues', field: 'units', as: 'n_1' },
      ],
    });
  });

  it('leaves amounts whole when the layer is counted whole (#862)', async () => {
    const { svc, v3 } = setup();
    await svc.pdf({ id: 'u1' } as never, {
      ...body(PUBLIC_ITEM),
      layers: [
        {
          itemId: PUBLIC_ITEM,
          layerKey: 'parcels',
          title: 'Parcels',
          sumFields: ['value'],
          fields: [{ name: 'value', amount: true }],
        },
      ],
    });
    const aggs = (v3.aggregateFeatures.mock.calls[0]![2] as { aggs: Array<{ op: string }> }).aggs;
    expect(aggs.map((a) => a.op)).toEqual(['count', 'area', 'sum']);
  });

  it('names a layer the caller cannot read as unavailable and reads nothing from it', async () => {
    const { svc, v3 } = setup();
    const { pdf } = await svc.pdf({ id: 'u1' } as never, body(PRIVATE_ITEM));
    expect(v3.aggregateFeatures).not.toHaveBeenCalled();
    expect(pdf.toString()).toContain('unavailable Parcels');
  });

  it('renders in the anonymous pool only for a caller who is not signed in', async () => {
    const { svc, reports } = setup();
    await svc.pdf(null, body(PUBLIC_ITEM));
    expect(reports.pdf.mock.calls[0]![2]).toEqual({ anonymous: true });
    await svc.pdf({ id: 'u1' } as never, body(PUBLIC_ITEM));
    expect(reports.pdf.mock.calls[1]![2]).toEqual({ anonymous: false });
  });

  it('lets an anonymous caller read public layers only', async () => {
    const { svc, v3 } = setup();
    await svc.pdf(null, body(PUBLIC_ITEM));
    expect(v3.aggregateFeatures).toHaveBeenCalled();
    v3.aggregateFeatures.mockClear();
    const { pdf } = await svc.pdf(null, body(PRIVATE_ITEM));
    expect(v3.aggregateFeatures).not.toHaveBeenCalled();
    expect(pdf.toString()).toContain('unavailable Parcels');
  });
});

describe('WhatsHereReportService with many layers (#796)', () => {
  it('reads all 49 layers of a screening map, in order', async () => {
    const { svc, v3 } = setup();
    const titles = Array.from({ length: 49 }, (_, i) => `Layer ${i + 1}`);
    const { pdf } = await svc.pdf({ id: 'u1' } as never, {
      ...body(PUBLIC_ITEM),
      layers: titles.map((title) => ({ itemId: PUBLIC_ITEM, layerKey: 'parcels', title })),
    });
    // Count plus breakdown per layer would be 98; no breakdown asked here.
    expect(v3.aggregateFeatures).toHaveBeenCalledTimes(49);
    const html = pdf.toString();
    let last = -1;
    for (const t of titles) {
      const at = html.indexOf(`<td>${t}</td>`);
      expect(at).toBeGreaterThan(last);
      last = at;
    }
  });
});

describe('WhatsHereReportService combined aggregate', () => {
  const entry = (itemId: string, extra: Record<string, unknown> = {}) => ({
    itemId,
    layerKey: 'parcels',
    aggs: ['count', 'sum:value'],
    ...extra,
  });

  it('answers every layer in one call, each under the caller own scope', async () => {
    const { svc, v3, sharing } = setup();
    const out = await svc.aggregateBatch({ id: 'u1', orgId: 'o1' } as never, {
      areaId: AREA,
      requests: [entry(PUBLIC_ITEM), entry(PUBLIC_ITEM, { groupBy: 'zone', limit: 50 })],
    });
    expect(out.results).toHaveLength(2);
    expect(out.results[0]).toMatchObject({ ok: true, truncated: false });
    expect(v3.aggregateFeatures).toHaveBeenCalledTimes(2);
    expect(sharing.featureScopeFor).toHaveBeenCalledTimes(1);
    const args = v3.aggregateFeatures.mock.calls[1]![2] as unknown as {
      aggs: Array<{ as: string }>;
    };
    expect(args).toMatchObject({
      groupBy: ['zone'],
      limit: 50,
      areaOfInterestId: AREA,
      geoLimit: { type: 'Polygon' },
      ownRowsOnly: { userId: 'u1' },
    });
    expect(args.aggs.map((a) => a.as)).toEqual(['count', 'sum:value']);
  });

  it('reports an unreadable layer as a failed entry and still answers the others', async () => {
    const { svc } = setup();
    const out = await svc.aggregateBatch({ id: 'u1', orgId: 'o1' } as never, {
      areaId: AREA,
      requests: [entry(PRIVATE_ITEM), entry(PUBLIC_ITEM)],
    });
    expect(out.results[0]).toEqual({ ok: false, status: 404, message: 'Not found.' });
    expect(out.results[1]).toMatchObject({ ok: true });
  });

  it('refuses a field the layer does not have, without reading it', async () => {
    const { svc, v3 } = setup();
    const out = await svc.aggregateBatch({ id: 'u1', orgId: 'o1' } as never, {
      areaId: AREA,
      requests: [entry(PUBLIC_ITEM, { aggs: ['sum:nope'] }), entry(PUBLIC_ITEM, { groupBy: 'gone' })],
    });
    expect(out.results[0]).toMatchObject({ ok: false, status: 400 });
    expect(out.results[1]).toMatchObject({ ok: false, status: 400 });
    expect(v3.aggregateFeatures).not.toHaveBeenCalled();
  });

  it('lets an anonymous caller read public layers only', async () => {
    const { svc } = setup();
    const out = await svc.aggregateBatch(null, {
      areaId: AREA,
      requests: [entry(PUBLIC_ITEM), entry(PRIVATE_ITEM)],
    });
    expect(out.results[0]).toMatchObject({ ok: true });
    expect(out.results[1]).toMatchObject({ ok: false, status: 404 });
  });

  it('does not leak an unexpected failure message', async () => {
    const { svc, v3 } = setup();
    v3.aggregateFeatures.mockRejectedValueOnce(new Error('relation "secret" does not exist'));
    const out = await svc.aggregateBatch({ id: 'u1', orgId: 'o1' } as never, {
      areaId: AREA,
      requests: [entry(PUBLIC_ITEM)],
    });
    expect(out.results[0]).toEqual({ ok: false, status: 500, message: 'This layer could not be read.' });
  });

  it('refuses an area that has expired', async () => {
    const { svc, areas } = setup();
    areas.resolve.mockResolvedValueOnce(undefined as never);
    await expect(
      svc.aggregateBatch(null, { areaId: AREA, requests: [entry(PUBLIC_ITEM)] }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('stops and answers as overloaded when the aggregate lane is full, instead of failing every layer', async () => {
    const { svc, v3 } = setup();
    v3.aggregateFeatures.mockImplementation(async () => {
      throw new TileCacheOverloadError(8, 8, 'aggregates');
    });
    await expect(
      svc.aggregateBatch({ id: 'u1', orgId: 'o1' } as never, {
        areaId: AREA,
        requests: Array.from({ length: 30 }, () => entry(PUBLIC_ITEM)),
      }),
    ).rejects.toBeInstanceOf(TileCacheOverloadError);
    // The workers that had an entry in hand finish it; nobody takes another.
    expect(v3.aggregateFeatures.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('stops taking entries once the client has hung up, and passes the signal to every read', async () => {
    const { svc, v3 } = setup();
    const controller = new AbortController();
    v3.aggregateFeatures.mockImplementation(async () => {
      controller.abort();
      throw new TileCacheAbortedError();
    });
    await expect(
      svc.aggregateBatch(
        { id: 'u1', orgId: 'o1' } as never,
        { areaId: AREA, requests: Array.from({ length: 30 }, () => entry(PUBLIC_ITEM)) },
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(TileCacheAbortedError);
    expect(v3.aggregateFeatures.mock.calls.length).toBeLessThanOrEqual(4);
    const args = v3.aggregateFeatures.mock.calls[0]![2] as unknown as { signal?: AbortSignal };
    expect(args.signal).toBe(controller.signal);
  });

  it('does not start reading when the client is already gone', async () => {
    const { svc, v3 } = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      svc.aggregateBatch(null, { areaId: AREA, requests: [entry(PUBLIC_ITEM)] }, controller.signal),
    ).rejects.toBeInstanceOf(TileCacheAbortedError);
    expect(v3.aggregateFeatures).not.toHaveBeenCalled();
  });

  it('looks up a layer access once however many entries read it', async () => {
    const { svc, sharing, v3 } = setup();
    const out = await svc.aggregateBatch({ id: 'u1', orgId: 'o1' } as never, {
      areaId: AREA,
      requests: [entry(PUBLIC_ITEM), entry(PUBLIC_ITEM, { groupBy: 'zone' }), entry(PUBLIC_ITEM, { aggs: ['count'] })],
    });
    expect(out.results.every((r) => r.ok)).toBe(true);
    expect(v3.aggregateFeatures).toHaveBeenCalledTimes(3);
    expect(sharing.featureScopeFor).toHaveBeenCalledTimes(1);
  });
});
