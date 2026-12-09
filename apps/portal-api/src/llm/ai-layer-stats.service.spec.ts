// SPDX-License-Identifier: AGPL-3.0-or-later
import { AiLayerStatsService } from './ai-layer-stats.service.js';

const user = { id: 'u', orgId: 'org-1' };

function setup(opts: {
  item?: unknown;
  aggregate?: jest.Mock;
  scope?: { geoLimit?: unknown; rowScope?: string; userId?: string };
}) {
  const items = {
    get: jest.fn(async () =>
      opts.item === undefined
        ? {
            id: 'item-1',
            type: 'data_layer',
            orgId: 'org-1',
            data: { layers: [{ id: 'buildings', editingPolicy: 'all-rows' }] },
            shares: [],
          }
        : opts.item,
    ),
  };
  const sharing = {
    featureScopeFor: jest.fn(async () => opts.scope ?? { rowScope: 'all' }),
  };
  const features = { aggregateFeatures: opts.aggregate ?? jest.fn() };
  const service = new AiLayerStatsService(items as never, sharing as never, features as never);
  return { service, items, sharing, features };
}

describe('AiLayerStatsService.histogram', () => {
  it('reads the range, then a 200 bar histogram, and closes the open bars', async () => {
    const aggregate = jest
      .fn()
      .mockResolvedValueOnce({ groups: [{ key: {}, values: { min: 2, max: 40 } }], truncated: false })
      .mockResolvedValueOnce({
        groups: [
          { key: {}, values: { n: 5 }, bin: { lower: null, upper: 3 } },
          { key: {}, values: { n: 7 }, bin: { lower: 3, upper: 39 } },
          { key: {}, values: { n: 1 }, bin: { lower: 39, upper: null } },
          { key: {}, values: { n: 9 } },
        ],
        truncated: false,
      });
    const { service, features } = setup({ aggregate });
    const result = await service.histogram(user as never, 'item-1', 'buildings', 'height');
    expect(result).toEqual({
      min: 2,
      max: 40,
      bins: [
        { lower: 2, upper: 3, count: 5 },
        { lower: 3, upper: 39, count: 7 },
        { lower: 39, upper: 40, count: 1 },
      ],
    });
    expect(features.aggregateFeatures.mock.calls[1]![2]).toMatchObject({
      bin: { field: 'height', mode: 'count', count: 200 },
    });
  });

  it('passes the caller\'s geo limit and own-rows rule to every read', async () => {
    const aggregate = jest
      .fn()
      .mockResolvedValue({ groups: [{ key: {}, values: { min: 1, max: 9 } }], truncated: false });
    const geoLimit = { type: 'Polygon', coordinates: [] };
    const { service } = setup({
      aggregate,
      scope: { geoLimit, rowScope: 'own', userId: 'u' },
    });
    await service.histogram(user as never, 'item-1', 'buildings', 'height');
    for (const call of aggregate.mock.calls) {
      expect(call[2]).toMatchObject({ geoLimit, ownRowsOnly: { userId: 'u' } });
    }
  });

  it('has no bars when every value is the same', async () => {
    const aggregate = jest
      .fn()
      .mockResolvedValue({ groups: [{ key: {}, values: { min: 5, max: 5 } }], truncated: false });
    const { service } = setup({ aggregate });
    expect(await service.histogram(user as never, 'item-1', 'buildings', 'height')).toEqual({
      min: 5,
      max: 5,
      bins: [],
    });
    expect(aggregate).toHaveBeenCalledTimes(1);
  });

  it('answers null when the layer has no numbers', async () => {
    const aggregate = jest
      .fn()
      .mockResolvedValue({ groups: [{ key: {}, values: { min: null, max: null } }], truncated: false });
    const { service } = setup({ aggregate });
    expect(await service.histogram(user as never, 'item-1', 'buildings', 'height')).toBeNull();
  });

  it('answers null for another org\'s item, a missing layer, or a failed read', async () => {
    const aggregate = jest.fn();
    expect(
      await setup({
        aggregate,
        item: { id: 'i', type: 'data_layer', orgId: 'org-2', data: { layers: [{ id: 'buildings' }] } },
      }).service.histogram(user as never, 'item-1', 'buildings', 'height'),
    ).toBeNull();
    expect(
      await setup({ aggregate }).service.histogram(user as never, 'item-1', 'roads', 'height'),
    ).toBeNull();
    expect(aggregate).not.toHaveBeenCalled();
    expect(
      await setup({ aggregate: jest.fn().mockRejectedValue(new Error('boom')) }).service.histogram(
        user as never,
        'item-1',
        'buildings',
        'height',
      ),
    ).toBeNull();
  });
});

describe('AiLayerStatsService.commonValues', () => {
  it('lists the most common values and drops blanks and nulls', async () => {
    const aggregate = jest.fn().mockResolvedValue({
      groups: [
        { key: { use: 'house' }, values: { n: 9 } },
        { key: { use: null }, values: { n: 8 } },
        { key: { use: '' }, values: { n: 7 } },
        { key: { use: 'shed' }, values: { n: 6 } },
      ],
      truncated: true,
    });
    const { service } = setup({ aggregate });
    expect(await service.commonValues(user as never, 'item-1', 'buildings', 'use', 5)).toEqual({
      values: ['house', 'shed'],
      truncated: true,
    });
    expect(aggregate.mock.calls[0]![2]).toMatchObject({ groupBy: ['use'], limit: 5 });
  });
});
