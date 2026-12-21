// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnprocessableEntityException } from '@nestjs/common';

import { networkLayerItemIds, parseNetworkData } from './network-data.js';

const layer = (itemId: string) => ({ itemId, layerKey: 'main' });

describe('parseNetworkData', () => {
  it('fills the defaults', () => {
    expect(parseNetworkData({ kind: 'water', pipes: layer('a') })).toEqual({
      version: 1,
      kind: 'water',
      pipes: layer('a'),
      links: [],
      dismissed: [],
    });
  });

  it('keeps the customers layer and the columns a trace adds up', () => {
    const d = parseNetworkData({
      kind: 'water',
      pipes: layer('a'),
      customers: layer('d'),
      customerLabelField: 'account',
      customerSumFields: ['use', 'use', 'units', ''],
    });
    expect(d).toMatchObject({ customers: layer('d'), customerLabelField: 'account', customerSumFields: ['use', 'units'] });
    expect(networkLayerItemIds({ kind: 'water', pipes: layer('a'), customers: layer('d') })).toEqual(['a', 'd']);
  });

  it('keeps valves, structures and settings', () => {
    const d = parseNetworkData({
      kind: 'gravity',
      pipes: layer('a'),
      valves: layer('b'),
      structures: layer('c'),
      tolerance: 1,
      valveClosedField: 'state',
      reversedField: 'flip',
    });
    expect(d).toMatchObject({ kind: 'gravity', valves: layer('b'), structures: layer('c'), tolerance: 1, valveClosedField: 'state', reversedField: 'flip' });
  });

  it('says what to fix in plain words', () => {
    for (const bad of [null, {}, { kind: 'steam', pipes: layer('a') }, { kind: 'water' }, { kind: 'water', pipes: { itemId: '' } }, { kind: 'water', pipes: layer('a'), tolerance: 0 }]) {
      expect(() => parseNetworkData(bad)).toThrow(UnprocessableEntityException);
    }
    expect(() => parseNetworkData({ kind: 'water' })).toThrow(/choose the pipes layer/);
  });

  it('drops stored joins that are malformed and keeps good ones, with their ids', () => {
    const good = {
      id: 'L1',
      from: { pipeId: 'a', end: 1, at: { lon: -80, lat: 43 } },
      to: { pipeId: 'b', end: 0, at: { lon: -80, lat: 43 } },
      createdAt: '2026-12-19T00:00:00Z',
      createdBy: 'u1',
    };
    const onSide = { ...good, id: 'L2', to: { pipeId: 'b', position: 12.5, at: { lon: -80, lat: 43 } } };
    const d = parseNetworkData({
      kind: 'water',
      pipes: layer('a'),
      links: [good, onSide, { id: 'L3' }, { ...good, id: '', from: good.from }, { ...good, id: 'L4', from: { ...good.from, at: { lon: 500, lat: 0 } } }],
    });
    expect(d.links.map((l) => l.id)).toEqual(['L1', 'L2']);
  });

  it('keeps only string dismissal keys', () => {
    expect(parseNetworkData({ kind: 'water', pipes: layer('a'), dismissed: ['end:p:0', 7, null] }).dismissed).toEqual(['end:p:0']);
  });
});

describe('networkLayerItemIds', () => {
  it('lists each layer item once', () => {
    expect(networkLayerItemIds({ pipes: layer('a'), valves: layer('a'), structures: layer('c') }).sort()).toEqual(['a', 'c']);
    expect(networkLayerItemIds(null)).toEqual([]);
  });
});
