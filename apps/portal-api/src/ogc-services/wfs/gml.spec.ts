// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseOgcXml } from '../ogc-xml.js';
import { parseSrsName, readGml, writeGml } from './gml.js';

const NS = 'xmlns:gml="http://www.opengis.net/gml/3.2"';
const read = (xml: string) => readGml(parseOgcXml(xml));

describe('parseSrsName', () => {
  it('keeps the authority axis order for URNs and URLs, not for the short form', () => {
    expect(parseSrsName('urn:ogc:def:crs:EPSG::4326')).toEqual({ epsg: 4326, latFirst: true });
    expect(parseSrsName('http://www.opengis.net/def/crs/EPSG/0/4326')).toEqual({ epsg: 4326, latFirst: true });
    expect(parseSrsName('EPSG:4326')).toEqual({ epsg: 4326, latFirst: false });
    expect(parseSrsName('urn:ogc:def:crs:EPSG::3857')).toEqual({ epsg: 3857, latFirst: false });
    expect(parseSrsName('urn:ogc:def:crs:OGC:1.3:CRS84')).toEqual({ epsg: 4326, latFirst: false });
    expect(parseSrsName(undefined)).toEqual({ epsg: 4326, latFirst: true });
  });
  it('refuses a name it does not know', () => {
    expect(() => parseSrsName('WGS84 please')).toThrow();
  });
});

describe('readGml', () => {
  it('swaps a latitude first point into x, y', () => {
    const g = read(`<gml:Point ${NS} srsName="urn:ogc:def:crs:EPSG::4326"><gml:pos>38.5 -79.25</gml:pos></gml:Point>`);
    expect(g.geojson).toEqual({ type: 'Point', coordinates: [-79.25, 38.5] });
    expect(g.srs.epsg).toBe(4326);
  });
  it('leaves a projected or short form point alone', () => {
    expect(read(`<gml:Point ${NS} srsName="EPSG:4326"><gml:pos>-79.25 38.5</gml:pos></gml:Point>`).geojson.coordinates).toEqual([-79.25, 38.5]);
    expect(read(`<gml:Point ${NS} srsName="urn:ogc:def:crs:EPSG::3857"><gml:pos>100 200</gml:pos></gml:Point>`).geojson.coordinates).toEqual([100, 200]);
  });
  it('reads a polygon with a hole and an envelope', () => {
    const p = read(
      `<gml:Polygon ${NS} srsName="EPSG:4326"><gml:exterior><gml:LinearRing><gml:posList>0 0 4 0 4 4 0 4 0 0</gml:posList></gml:LinearRing></gml:exterior>` +
        `<gml:interior><gml:LinearRing><gml:posList>1 1 2 1 2 2 1 2 1 1</gml:posList></gml:LinearRing></gml:interior></gml:Polygon>`,
    );
    expect((p.geojson.coordinates as unknown[]).length).toBe(2);
    const e = read(`<gml:Envelope ${NS} srsName="EPSG:4326"><gml:lowerCorner>-80 38</gml:lowerCorner><gml:upperCorner>-79 39</gml:upperCorner></gml:Envelope>`);
    expect(e.envelope).toBe(true);
    expect((e.geojson.coordinates as number[][][])[0]![0]).toEqual([-80, 38]);
  });
  it('reads multi geometries and GML 2 style coordinates', () => {
    const m = read(`<gml:MultiPoint ${NS} srsName="EPSG:4326"><gml:pointMember><gml:Point><gml:pos>1 2</gml:pos></gml:Point></gml:pointMember><gml:pointMember><gml:Point><gml:pos>3 4</gml:pos></gml:Point></gml:pointMember></gml:MultiPoint>`);
    expect(m.geojson).toEqual({ type: 'MultiPoint', coordinates: [[1, 2], [3, 4]] });
    const l = read(`<gml:LineString ${NS} srsName="EPSG:4326"><gml:coordinates>0,0 1,1</gml:coordinates></gml:LineString>`);
    expect(l.geojson.coordinates).toEqual([[0, 0], [1, 1]]);
  });
  it('refuses odd or oversized input', () => {
    expect(() => read(`<gml:Point ${NS}><gml:pos>a b</gml:pos></gml:Point>`)).toThrow();
    expect(() => read(`<gml:Point ${NS}><gml:pos>1 2 3</gml:pos></gml:Point>`)).toThrow();
    expect(() => read(`<gml:Surface ${NS}/>`)).toThrow(/not supported/);
    expect(() => read(`<Point/>`)).toThrow();
    const big = Array.from({ length: 60_000 }, (_, i) => `${i} ${i}`).join(' ');
    expect(() => read(`<gml:LineString ${NS} srsName="EPSG:4326"><gml:posList>${big}</gml:posList></gml:LineString>`)).toThrow(/vertices/);
  });
});

describe('vertex cap across members', () => {
  it('counts every member of a multi geometry toward one limit', () => {
    const ring = Array.from({ length: 20_000 }, (_, i) => `${i} ${i}`).join(' ');
    const member = `<gml:curveMember><gml:LineString><gml:posList>${ring}</gml:posList></gml:LineString></gml:curveMember>`;
    expect(() => read(`<gml:MultiCurve ${NS} srsName="EPSG:4326">${member}${member}${member}</gml:MultiCurve>`)).toThrow(/vertices/);
  });
});

describe('writeGml', () => {
  const lat = parseSrsName(undefined);
  it('writes a point latitude first for the default CRS, longitude first for the short form', () => {
    expect(writeGml({ type: 'Point', coordinates: [-79.25, 38.5] }, lat, 'f.1')).toBe(
      '<gml:Point gml:id="f.1" srsName="urn:ogc:def:crs:EPSG::4326"><gml:pos>38.5 -79.25</gml:pos></gml:Point>',
    );
    expect(writeGml({ type: 'Point', coordinates: [-79.25, 38.5] }, { epsg: 3857, latFirst: false }, 'f.1')).toContain('<gml:pos>-79.25 38.5</gml:pos>');
  });
  it('round trips a polygon with a hole through the reader', () => {
    const coords = [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]], [[1, 1], [2, 1], [2, 2], [1, 2], [1, 1]]];
    const xml = writeGml({ type: 'Polygon', coordinates: coords }, lat, 'f.2');
    const back = readGml(parseOgcXml(xml.replace('<gml:Polygon', `<gml:Polygon ${NS}`)));
    expect(back.geojson.coordinates).toEqual(coords);
  });
  it('writes multi geometries', () => {
    expect(writeGml({ type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]] }, lat, 'f.3')).toContain('<gml:MultiSurface');
    expect(writeGml({ type: 'MultiLineString', coordinates: [[[0, 0], [1, 1]]] }, lat, 'f.4')).toContain('<gml:MultiCurve');
    expect(() => writeGml({ type: 'GeometryCollection', geometries: [] }, lat, 'f.5')).toThrow();
  });
});
