// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

import {
  accessFingerprint,
  parseDeltaAfterParam,
  parseDeltaBboxParam,
  parseDeltaLimit,
  parseSinceParam,
  syncVersionSource,
  tagLayerRefusal,
} from './layer-delta.js';

describe('parseSinceParam', () => {
  it('defaults missing or empty to 0', () => {
    expect(parseSinceParam(undefined)).toBe(0);
    expect(parseSinceParam('')).toBe(0);
  });

  it('accepts non-negative integers', () => {
    expect(parseSinceParam('0')).toBe(0);
    expect(parseSinceParam('42')).toBe(42);
  });

  it.each(['-1', '1.5', 'abc', '1e3'])('refuses %s', (raw) => {
    expect(() => parseSinceParam(raw)).toThrow(BadRequestException);
  });
});

describe('parseDeltaLimit', () => {
  it('defaults to 1000', () => {
    expect(parseDeltaLimit(undefined)).toBe(1000);
  });

  it('accepts the max', () => {
    expect(parseDeltaLimit('10000')).toBe(10000);
  });

  it.each(['0', '10001', 'nope'])('refuses %s', (raw) => {
    expect(() => parseDeltaLimit(raw)).toThrow(BadRequestException);
  });
});

describe('syncVersionSource', () => {
  it('stamps syncVersion under source.details for delta filters', () => {
    expect(syncVersionSource(7)).toEqual({
      kind: 'data_layer:write',
      details: { syncVersion: 7 },
    });
  });
});

describe('parseDeltaAfterParam', () => {
  it('treats missing or empty as no cursor', () => {
    expect(parseDeltaAfterParam(undefined)).toBeUndefined();
    expect(parseDeltaAfterParam('')).toBeUndefined();
  });

  it('accepts an observation uuid and lowercases it', () => {
    expect(parseDeltaAfterParam('0190A0B0-0000-7000-8000-00000000000A')).toBe(
      '0190a0b0-0000-7000-8000-00000000000a',
    );
  });

  it.each(['1', 'abc', "x' OR 1=1"])('refuses %s', (raw) => {
    expect(() => parseDeltaAfterParam(raw)).toThrow(BadRequestException);
  });
});

describe('parseDeltaBboxParam', () => {
  it('means the whole layer when absent', () => {
    expect(parseDeltaBboxParam(undefined)).toBeUndefined();
    expect(parseDeltaBboxParam('')).toBeUndefined();
  });

  it('reads west,south,east,north', () => {
    expect(parseDeltaBboxParam('-117.2,33.9,-116.9,34.1')).toEqual([-117.2, 33.9, -116.9, 34.1]);
  });

  it.each(['1,2,3', '1,2,3,4,5', '1,,3,4', 'a,b,c,d', '5,0,1,1', '0,5,1,1', 'Infinity,0,1,1'])(
    'refuses %s',
    (raw) => {
      expect(() => parseDeltaBboxParam(raw)).toThrow(BadRequestException);
    },
  );
});

describe('accessFingerprint', () => {
  const area = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
  it('is stable for the same reach and moves when the reach narrows', () => {
    const open = accessFingerprint({});
    expect(accessFingerprint({})).toBe(open);
    expect(accessFingerprint({ geoLimit: area })).not.toBe(open);
    expect(accessFingerprint({ ownRowsUserId: 'U1' })).not.toBe(open);
    expect(accessFingerprint({ ownRowsUserId: 'u1' })).toBe(accessFingerprint({ ownRowsUserId: 'U1' }));
    expect(accessFingerprint({ ownRowsUserId: 'u2' })).not.toBe(accessFingerprint({ ownRowsUserId: 'u1' }));
    expect(accessFingerprint({ parentIds: ['a'] })).not.toBe(accessFingerprint({ parentIds: ['a', 'b'] }));
    expect(accessFingerprint({ parentIds: ['b', 'a'] })).toBe(accessFingerprint({ parentIds: ['a', 'b'] }));
  });

  it('does not change when several area shares come back in another order', () => {
    const other = { type: 'Polygon', coordinates: [[[5, 5], [6, 5], [6, 6], [5, 5]]] };
    const ab = { type: 'GeometryCollection', geometries: [area, other] };
    const ba = { type: 'GeometryCollection', geometries: [other, area] };
    expect(accessFingerprint({ geoLimit: ba })).toBe(accessFingerprint({ geoLimit: ab }));
    expect(accessFingerprint({ geoLimit: { type: 'GeometryCollection', geometries: [area] } })).not.toBe(
      accessFingerprint({ geoLimit: ab }),
    );
  });
});

describe('tagLayerRefusal', () => {
  it('names a 403 and a 404 of a layer read, and leaves anything else as it was', () => {
    const forbidden = tagLayerRefusal(new ForbiddenException('No access.')) as ForbiddenException;
    expect(forbidden.getStatus()).toBe(403);
    expect((forbidden.getResponse() as { code: string }).code).toBe('layer_not_readable');
    const gone = tagLayerRefusal(new NotFoundException('Missing.')) as NotFoundException;
    expect((gone.getResponse() as { code: string }).code).toBe('layer_not_found');
    const coded = new ForbiddenException({ message: 'Read only.', code: 'org_read_only' });
    expect(tagLayerRefusal(coded)).toBe(coded);
    const other = new BadRequestException('x');
    expect(tagLayerRefusal(other)).toBe(other);
  });
});
