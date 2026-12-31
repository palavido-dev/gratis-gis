// SPDX-License-Identifier: AGPL-3.0-or-later
import { mapAnswerPhrase, responseValueToGeoJson } from './map-answer-geo.js';

const line = { type: 'LineString', coordinates: [[-122.123456789, 47.6], [-122.2, 47.7]] };
const poly = { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };

describe('responseValueToGeoJson', () => {
  it('still reads a point answer', () => {
    expect(responseValueToGeoJson({ lat: 1, lng: 2 }, 'point')).toEqual({ type: 'Point', coordinates: [2, 1] });
  });

  it('takes a stored path as the record geometry, rounded', () => {
    expect(responseValueToGeoJson(line, 'line')).toEqual({
      type: 'LineString',
      coordinates: [[-122.1234568, 47.6], [-122.2, 47.7]],
    });
  });

  it('takes a stored area as the record geometry', () => {
    expect(responseValueToGeoJson(poly, 'polygon')).toEqual(poly);
  });

  it('leaves the record with no geometry for anything else, rather than failing the submission', () => {
    expect(responseValueToGeoJson([{ lat: 1, lng: 2 }], 'line')).toBeUndefined();
    expect(responseValueToGeoJson(poly, 'line')).toBeUndefined();
    expect(responseValueToGeoJson(line, 'polygon')).toBeUndefined();
    expect(responseValueToGeoJson({ type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [2, 2]]] }, 'polygon')).toBeUndefined();
    expect(responseValueToGeoJson(null, 'line')).toBeUndefined();
  });
});

describe('mapAnswerPhrase', () => {
  it('describes an older list of points as a short phrase', () => {
    const pts = [{ lat: 1, lng: 2 }, { lat: 3, lng: 4 }, { lat: 5, lng: 6 }];
    expect(mapAnswerPhrase('geotrace', pts)).toBe('Path, 3 points');
    expect(mapAnswerPhrase('geoshape', pts)).toBe('Area, 3 corners');
  });

  it('describes each map answer in a few words', () => {
    expect(mapAnswerPhrase('geotrace', line)).toBe('Path, 2 points, 12.51 km');
    expect(mapAnswerPhrase('geoshape', poly)).toBe('Area, 3 corners, 6181.94 km\u00b2');
    expect(mapAnswerPhrase('route', { waypoints: [[0, 0], [1, 1], [2, 2]] })).toBe('Route, 3 stops');
    expect(mapAnswerPhrase('area-buffer', { distanceMeters: 50 })).toBe('Buffer of 50 m');
    expect(mapAnswerPhrase('pick-feature', { featureId: 'x' })).toBe('A feature on the map');
    expect(mapAnswerPhrase('text', { a: 1 })).toBeNull();
  });
});
