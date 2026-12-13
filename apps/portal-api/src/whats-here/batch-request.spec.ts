// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { MAX_BATCH_ENTRIES, parseBatchRequest } from './batch-request.js';

const AREA = 'a'.repeat(32);
const ITEM = '11111111-2222-4333-8444-555555555555';
const ok = { itemId: ITEM, layerKey: 'parcels', aggs: ['count'] };

describe('parseBatchRequest', () => {
  it('parses ops the way the single layer route does', () => {
    const r = parseBatchRequest({
      areaId: AREA,
      requests: [
        { ...ok, aggs: ['count', 'sum:POP', 'wavg:PRICE:UNITS', 'sumInside:POP', 'area'], groupBy: 'CLASS', limit: 50 },
      ],
    });
    expect(r.entries[0]!.aggs.map((a) => a.as)).toEqual([
      'count',
      'sum:POP',
      'wavg:PRICE:UNITS',
      'sumInside:POP',
      'area',
    ]);
    expect(r.entries[0]!.aggs[2]).toMatchObject({ op: 'wavg', field: 'PRICE', weight: 'UNITS' });
    expect(r.entries[0]).toMatchObject({ groupBy: ['CLASS'], limit: 50 });
  });

  it.each([
    ['no body', null],
    ['no area', { requests: [ok] }],
    ['a bad area id', { areaId: 'x', requests: [ok] }],
    ['no requests', { areaId: AREA, requests: [] }],
    ['a bad item id', { areaId: AREA, requests: [{ ...ok, itemId: 'nope' }] }],
    ['no layer key', { areaId: AREA, requests: [{ ...ok, layerKey: '' }] }],
    ['no aggs', { areaId: AREA, requests: [{ ...ok, aggs: [] }] }],
    ['nine aggs', { areaId: AREA, requests: [{ ...ok, aggs: Array(9).fill('count') }] }],
    ['an unknown op', { areaId: AREA, requests: [{ ...ok, aggs: ['median:POP'] }] }],
    ['a count with a field', { areaId: AREA, requests: [{ ...ok, aggs: ['count:POP'] }] }],
    ['three group fields', { areaId: AREA, requests: [{ ...ok, groupBy: 'A,B,C' }] }],
    ['a huge limit', { areaId: AREA, requests: [{ ...ok, limit: 100000 }] }],
  ])('rejects %s', (_n, body) => {
    expect(() => parseBatchRequest(body)).toThrow(BadRequestException);
  });

  it('caps the number of entries', () => {
    expect(() =>
      parseBatchRequest({ areaId: AREA, requests: Array(MAX_BATCH_ENTRIES + 1).fill(ok) }),
    ).toThrow(/At most/);
    expect(parseBatchRequest({ areaId: AREA, requests: Array(MAX_BATCH_ENTRIES).fill(ok) }).entries).toHaveLength(
      MAX_BATCH_ENTRIES,
    );
  });
});

describe('parseBatchRequest two group fields', () => {
  it('takes two fields separated by a comma', () => {
    const r = parseBatchRequest({
      areaId: 'a'.repeat(32),
      requests: [
        {
          itemId: '11111111-1111-4111-8111-111111111111',
          layerKey: 'lyr',
          aggs: ['count'],
          groupBy: 'NAME,ADDRESS',
        },
      ],
    });
    expect(r.entries[0]!.groupBy).toEqual(['NAME', 'ADDRESS']);
  });
});
