// SPDX-License-Identifier: AGPL-3.0-or-later
import { describeObjectAnswer, describeUnknownObject } from './answer-object-text.js';

describe('describeObjectAnswer', () => {
  it('reads a location as coordinates, not JSON', () => {
    expect(describeObjectAnswer('geopoint', { lat: 15, lng: 0.175781 })).toBe('15.00000, 0.17578');
    expect(describeObjectAnswer('geopoint', { lat: 47.6, lng: -122.3, accuracy: 4.4 })).toBe(
      '47.60000, -122.30000 (accurate to about 4 m)',
    );
  });
  it('joins a name and an address', () => {
    expect(describeObjectAnswer('name', { first: 'Ada', last: 'Lovelace' })).toBe('Ada Lovelace');
    expect(describeObjectAnswer('address', { street1: '1 Main St', city: 'Reno', region: 'NV', postal: '89501' })).toBe(
      '1 Main St, Reno, NV 89501',
    );
  });
  it('counts hotspot points and labels matrix answers', () => {
    expect(describeObjectAnswer('image-hotspot', [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }])).toBe('2 points marked');
    expect(
      describeObjectAnswer(
        'matrix-single',
        { r1: 'a', r2: 'b' },
        { rows: [{ id: 'r1', label: 'Roads' }], columns: [{ value: 'a', label: 'Good' }] },
      ),
    ).toBe('Roads: Good; r2: b');
  });
  it('reads dropdown, multi and rating grids', () => {
    expect(
      describeObjectAnswer(
        'matrix-dropdown',
        { r1: { c1: 'x' } },
        {
          rows: [{ id: 'r1', label: 'Roads' }],
          columns: [{ value: 'c1', label: 'Now', choices: [{ value: 'x', label: 'Poor' }] }],
        },
      ),
    ).toBe('Roads: Now: Poor');
    expect(describeObjectAnswer('matrix-multi', { r1: ['a', 'b'] }, { rows: [{ id: 'r1', label: 'R' }] })).toBe('R: a, b');
    expect(describeObjectAnswer('matrix-rating', { r1: 4 }, { rows: [{ id: 'r1', label: 'R' }] })).toBe('R: 4');
  });
  it('skips empty hotspots and blank names', () => {
    expect(describeObjectAnswer('image-hotspot', [])).toBeNull();
    expect(describeObjectAnswer('name', { first: '' })).toBeNull();
  });
  it('returns null for anything else', () => {
    expect(describeObjectAnswer('text', 'hi')).toBeNull();
    expect(describeObjectAnswer('geopoint', { foo: 1 })).toBeNull();
  });
  it('falls back to key: value pairs', () => {
    expect(describeUnknownObject({ a: 1, b: '', c: 'x' })).toBe('a: 1; c: x');
  });
});
