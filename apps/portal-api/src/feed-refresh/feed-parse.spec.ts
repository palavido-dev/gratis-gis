// SPDX-License-Identifier: AGPL-3.0-or-later
import { FeedParseError, parseCsv, parseFeed, parseGeoJson, parseGeoRss, parseKml, parseWkt } from './feed-parse.js';

describe('GeoJSON and ArcGIS responses', () => {
  it('reads a FeatureCollection and lists its columns', () => {
    const out = parseGeoJson(
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', geometry: { type: 'Point', coordinates: [-117.1, 33.2] }, properties: { id: 'a', n: 4 } },
          { type: 'Feature', geometry: null, properties: { id: 'b', note: 'x' } },
        ],
      }),
    );
    expect(out.features).toHaveLength(2);
    expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [-117.1, 33.2] });
    expect(out.features[1]!.geometry).toBeNull();
    expect(out.columns).toEqual(['id', 'n', 'note']);
  });

  it('drops a shape that is not longitude and latitude instead of failing the feed', () => {
    const out = parseGeoJson(
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          { type: 'Feature', geometry: { type: 'Point', coordinates: [500000, 4000000] }, properties: { id: 'projected' } },
          { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { id: 'ok' } },
        ],
      }),
    );
    expect(out.features.map((f) => f.geometry !== null)).toEqual([false, true]);
  });

  it('reports an ArcGIS error body with its message', () => {
    expect(() => parseGeoJson('{"error":{"code":400,"message":"Invalid query"}}')).toThrow(/Invalid query/);
  });

  it('refuses a body that is not JSON or not features', () => {
    expect(() => parseGeoJson('<html>')).toThrow(FeedParseError);
    expect(() => parseGeoJson('{"hello":1}')).toThrow(/not a GeoJSON/);
  });

  it('stores nested values as text rather than losing them', () => {
    const out = parseGeoJson(
      JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: null, properties: { tags: ['a', 'b'] } }] }),
    );
    expect(out.features[0]!.properties.tags).toBe('["a","b"]');
  });
});

describe('CSV', () => {
  it('finds latitude and longitude columns by name', () => {
    const out = parseCsv('id,Latitude,Longitude,name\n1,33.5,-117.2,"Smith, J"\n2,,,none\n');
    expect(out.columns).toEqual(['id', 'name']);
    expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [-117.2, 33.5] });
    expect(out.features[0]!.properties).toEqual({ id: '1', name: 'Smith, J' });
    expect(out.features[1]!.geometry).toBeNull();
  });

  it('uses the columns the author named', () => {
    const out = parseCsv('id,north,east\n1,33.5,-117.2\n', { latField: 'north', lonField: 'east' });
    expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [-117.2, 33.5] });
    expect(() => parseCsv('id,a\n1,2\n', { latField: 'nope', lonField: 'a' })).toThrow(/no column "nope"/);
  });

  it('reads a WKT column', () => {
    const out = parseCsv('id,wkt\n1,"POINT (-117 33)"\n2,"POLYGON ((0 0, 1 0, 1 1, 0 0))"\n');
    expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [-117, 33] });
    expect(out.features[1]!.geometry).toEqual({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] });
  });

  it('handles quotes, doubled quotes, newlines in a cell, a BOM, CRLF and semicolons', () => {
    const out = parseCsv('﻿id;name;lat;lon\r\n1;"a ""b""\nc";1;2\r\n');
    expect(out.features[0]!.properties.name).toBe('a "b"\nc');
    expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [2, 1] });
  });

  it('does not read a comma decimal as a number', () => {
    const out = parseCsv('id,lat,lon\n1,"33,5","-117,2"\n');
    expect(out.features[0]!.geometry).toBeNull();
  });

  it('refuses an empty file', () => {
    expect(() => parseCsv('')).toThrow(/empty/);
  });
});

describe('WKT', () => {
  it.each([
    ['LINESTRING (0 0, 1 1)', { type: 'LineString', coordinates: [[0, 0], [1, 1]] }],
    ['MULTIPOINT ((1 2), (3 4))', { type: 'MultiPoint', coordinates: [[1, 2], [3, 4]] }],
    ['MULTIPOINT (1 2, 3 4)', { type: 'MultiPoint', coordinates: [[1, 2], [3, 4]] }],
    ['SRID=4326;POINT Z (1 2 3)', { type: 'Point', coordinates: [1, 2] }],
    [
      'MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((5 5, 6 5, 6 6, 5 5)))',
      { type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]], [[[5, 5], [6, 5], [6, 6], [5, 5]]]] },
    ],
  ])('reads %s', (wkt, expected) => {
    expect(parseWkt(wkt)).toEqual(expected);
  });

  it.each(['', 'POINT EMPTY', 'POINT (a b)', 'CIRCLE (1 2)', 'POINT (1 2', 'POINT (999 2)'])('refuses %j', (wkt) => {
    expect(parseWkt(wkt)).toBeNull();
  });
});

describe('KML', () => {
  const kml = `<?xml version="1.0"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
  <Folder><Placemark><name>Gauge 1</name><description>North fork</description>
    <ExtendedData><Data name="flow"><value>12.5</value></Data></ExtendedData>
    <Point><coordinates>-117.5,33.5,0</coordinates></Point></Placemark></Folder>
  <Placemark><name>Trail</name><LineString><coordinates>0,0 1,1 2,2</coordinates></LineString></Placemark>
  <Placemark><name>Lot</name><Polygon><outerBoundaryIs><LinearRing><coordinates>0,0 1,0 1,1 0,0</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>
  <Placemark><name>Pair</name><MultiGeometry><Point><coordinates>1,1</coordinates></Point><Point><coordinates>2,2</coordinates></Point></MultiGeometry></Placemark>
</Document></kml>`;

  it('reads placemarks from nested folders with their data and shapes', () => {
    const out = parseKml(kml);
    expect(out.features).toHaveLength(4);
    // The reader groups elements by name, so order is not the file's.
    const byName = (n: string) => out.features.find((f) => f.properties.name === n)!;
    expect(byName('Gauge 1').properties).toEqual({ name: 'Gauge 1', description: 'North fork', flow: '12.5' });
    expect(byName('Gauge 1').geometry).toEqual({ type: 'Point', coordinates: [-117.5, 33.5] });
    expect(byName('Trail').geometry).toEqual({ type: 'LineString', coordinates: [[0, 0], [1, 1], [2, 2]] });
    expect(byName('Lot').geometry?.type).toBe('Polygon');
    expect(byName('Pair').geometry).toEqual({ type: 'MultiPoint', coordinates: [[1, 1], [2, 2]] });
    expect(out.columns).toEqual(expect.arrayContaining(['name', 'description', 'flow']));
  });

  it('refuses a document that is not KML', () => {
    expect(() => parseKml('<rss/>')).toThrow(FeedParseError);
    expect(() => parseKml('not xml')).toThrow(FeedParseError);
  });
});

describe('GeoRSS', () => {
  it('reads RSS items with georss:point, and puts latitude before longitude', () => {
    const out = parseGeoRss(`<?xml version="1.0"?>
<rss version="2.0" xmlns:georss="http://www.georss.org/georss"><channel><title>Quakes</title>
  <item><title>M 4.1</title><link>https://example.test/q1</link><guid>q1</guid><georss:point>33.5 -117.25</georss:point></item>
  <item><title>No place</title><guid>q2</guid></item>
</channel></rss>`);
    expect(out.features).toHaveLength(2);
    expect(out.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [-117.25, 33.5] });
    expect(out.features[0]!.properties).toMatchObject({ title: 'M 4.1', guid: 'q1', link: 'https://example.test/q1' });
    expect(out.features[1]!.geometry).toBeNull();
  });

  it('reads Atom entries with a GML point and W3C geo points', () => {
    const atom = parseGeoRss(`<feed xmlns="http://www.w3.org/2005/Atom" xmlns:georss="http://www.georss.org/georss" xmlns:gml="http://www.opengis.net/gml">
  <entry><title>A</title><id>a</id><link href="https://example.test/a"/><georss:where><gml:Point><gml:pos>10 20</gml:pos></gml:Point></georss:where></entry>
</feed>`);
    expect(atom.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [20, 10] });
    expect(atom.features[0]!.properties.link).toBe('https://example.test/a');
    const geo = parseGeoRss(`<rss xmlns:geo="http://www.w3.org/2003/01/geo/wgs84_pos#"><channel><item><title>G</title><geo:lat>1</geo:lat><geo:long>2</geo:long></item></channel></rss>`);
    expect(geo.features[0]!.geometry).toEqual({ type: 'Point', coordinates: [2, 1] });
  });

  it('reads a georss line and polygon', () => {
    const out = parseGeoRss(`<rss xmlns:georss="g"><channel>
  <item><title>L</title><georss:line>0 0 1 1</georss:line></item>
  <item><title>P</title><georss:polygon>0 0 0 1 1 1 0 0</georss:polygon></item></channel></rss>`);
    expect(out.features[0]!.geometry?.type).toBe('LineString');
    expect(out.features[1]!.geometry?.type).toBe('Polygon');
  });

  it('refuses a document that is not a feed', () => {
    expect(() => parseGeoRss('<html/>')).toThrow(/not an RSS or Atom/);
  });
});

describe('parseFeed', () => {
  it('chooses the reader by format', () => {
    expect(parseFeed('csv', 'a\n1\n').features).toHaveLength(1);
    expect(parseFeed('arcgis', '{"type":"FeatureCollection","features":[]}').features).toHaveLength(0);
  });
});

describe('column names that could reach a prototype', () => {
  it('drops __proto__ and constructor columns and keeps the rest', () => {
    const csv = 'id,__proto__,constructor,lat,lon\n1,x,y,33,-117\n';
    const out = parseFeed('csv', csv, {});
    const props = out.features[0]!.properties;
    expect(Object.keys(props)).toEqual(['id']);
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
    const gj = parseFeed(
      'geojson',
      '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":null,"properties":{"__proto__":{"polluted":true},"a":1}}]}',
      {},
    );
    expect(Object.keys(gj.features[0]!.properties)).toEqual(['a']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
