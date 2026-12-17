// SPDX-License-Identifier: AGPL-3.0-or-later
import { esriSchema } from '../../featureserver/esri-fields.js';
import { OgcServiceError } from '../ogc-exception.js';
import {
  buildCapabilities,
  buildDescribe,
  buildFeatureCollection,
  buildGeoJson,
  buildHits,
  parseKvp,
  parseXmlRequest,
  promoteGeometry,
  readFormat,
  type FeatureCollectionInput,
} from './wfs-core.js';
import { DEFAULT_SRS, parseSrsName } from './gml.js';
import { parseOgcXml } from '../ogc-xml.js';

const NAME = 'gg:L0a1b2c3d-1111-4222-8333-444455556666__roads';
const base = { service: 'WFS', request: 'GetFeature', typeNames: NAME };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof OgcServiceError) return e.code;
    throw e;
  }
  return 'none';
}

describe('parseKvp', () => {
  it('reads GetCapabilities with any key case', () => {
    expect(parseKvp({ SERVICE: 'wfs', Request: 'GetCapabilities' })).toEqual({ op: 'GetCapabilities' });
  });
  it('refuses other services, other versions and unknown operations', () => {
    expect(code(() => parseKvp({ service: 'WMS', request: 'GetCapabilities' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, version: '1.1.0' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ service: 'WFS', request: 'GetCapabilities', acceptVersions: '1.1.0' }))).toBe('VersionNegotiationFailed');
    expect(code(() => parseKvp({ service: 'WFS', request: 'Transaction' }))).toBe('OperationNotSupported');
    expect(code(() => parseKvp({ service: 'WFS' }))).toBe('MissingParameterValue');
  });
  it('parses a GetFeature request', () => {
    const r = parseKvp({ ...base, version: '2.0.0', count: '10', startIndex: '20', srsName: 'urn:ogc:def:crs:EPSG::3857', bbox: '1,2,3,4,EPSG:4326', outputFormat: 'application/json' });
    expect(r).toMatchObject({ op: 'GetFeature', typeName: NAME, count: 10, startIndex: 20, hits: false, format: 'geojson' });
    if (r.op !== 'GetFeature') throw new Error('wrong op');
    expect(r.srs).toEqual({ epsg: 3857, latFirst: false });
    expect(r.bbox).toEqual({ coords: [1, 2, 3, 4], srs: { epsg: 4326, latFirst: false } });
  });
  it('treats a bbox with no CRS as the default CRS, latitude first', () => {
    const r = parseKvp({ ...base, bbox: '38,-80,39,-79' });
    if (r.op !== 'GetFeature') throw new Error('wrong op');
    expect(r.bbox?.srs).toEqual(DEFAULT_SRS);
  });
  it('takes the type from a bare RESOURCEID', () => {
    const r = parseKvp({ service: 'WFS', request: 'GetFeature', resourceId: `${NAME.slice(3)}.12` });
    expect(r).toMatchObject({ typeName: NAME.slice(3), resourceIds: [`${NAME.slice(3)}.12`] });
  });
  it('refuses what it does not do, with OptionNotSupported', () => {
    expect(code(() => parseKvp({ ...base, sortBy: 'name' }))).toBe('OptionNotSupported');
    expect(code(() => parseKvp({ ...base, typeNames: `${NAME},${NAME}` }))).toBe('OptionNotSupported');
    expect(code(() => parseKvp({ ...base, storedquery_id: 'x' }))).toBe('OptionNotSupported');
  });
  it('refuses a filter combined with bbox, and bad numbers and formats', () => {
    expect(code(() => parseKvp({ ...base, bbox: '1,2,3,4', filter: '<Filter/>' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, count: '-1' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, bbox: '1,2,x,4' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, outputFormat: 'image/png' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, resultType: 'validate' }))).toBe('InvalidParameterValue');
  });
  it('reports an unparsable FILTER as OperationParsingFailed, and a non-Filter root as invalid', () => {
    expect(code(() => parseKvp({ ...base, filter: '<Filter' }))).toBe('OperationParsingFailed');
    expect(code(() => parseKvp({ ...base, filter: '<Other/>' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, filter: '<!DOCTYPE x [<!ENTITY a "b">]><Filter/>' }))).toBe('OperationParsingFailed');
  });
});

describe('parseXmlRequest', () => {
  const ns = 'xmlns="http://www.opengis.net/wfs/2.0" xmlns:fes="http://www.opengis.net/fes/2.0"';
  it('reads GetFeature with a Query, filter and property names', () => {
    const r = parseXmlRequest(
      `<GetFeature ${ns} service="WFS" version="2.0.0" count="5" startIndex="2"><Query typeNames="${NAME}" srsName="EPSG:3857"><PropertyName>name</PropertyName><fes:Filter><fes:ResourceId rid="x.1"/></fes:Filter></Query></GetFeature>`,
    );
    if (r.op !== 'GetFeature') throw new Error('wrong op');
    expect(r).toMatchObject({ typeName: NAME, count: 5, startIndex: 2, propertyNames: ['name'] });
    expect(r.filter?.local).toBe('Filter');
    expect(r.srs).toEqual({ epsg: 3857, latFirst: false });
  });
  it('reads DescribeFeatureType and GetCapabilities', () => {
    expect(parseXmlRequest(`<DescribeFeatureType ${ns} service="WFS"><TypeName>${NAME}</TypeName></DescribeFeatureType>`)).toEqual({ op: 'DescribeFeatureType', typeNames: [NAME] });
    expect(parseXmlRequest(`<GetCapabilities ${ns} service="WFS"/>`)).toEqual({ op: 'GetCapabilities' });
  });
  it('refuses an empty transaction, several queries, bad XML and an empty body', () => {
    expect(code(() => parseXmlRequest(`<Transaction ${ns} service="WFS"/>`))).toBe('MissingParameterValue');
    expect(code(() => parseXmlRequest(`<GetFeature ${ns}><Query typeNames="a"/><Query typeNames="b"/></GetFeature>`))).toBe('OptionNotSupported');
    expect(code(() => parseXmlRequest('<GetFeature'))).toBe('OperationParsingFailed');
    expect(code(() => parseXmlRequest(undefined))).toBe('MissingParameterValue');
    expect(code(() => parseXmlRequest(`<GetFeature ${ns} service="WMS"/>`))).toBe('InvalidParameterValue');
  });
});

describe('documents', () => {
  const schema = esriSchema([
    { name: 'name', type: 'string' },
    { name: 'lanes', type: 'number', storage: { numberKind: 'integer' } },
    { name: 'open', type: 'boolean' },
    { name: 'built', type: 'date' },
  ]);
  const local = NAME.slice(3);

  it('lists feature types in the capabilities', () => {
    const xml = buildCapabilities({ endpoint: 'https://x.test/api/ogc/wfs', title: 'T & Co', layers: [{ name: NAME, title: 'Roads <1>', description: '', bbox: [-80, 38, -79, 39] }] });
    expect(xml).toContain('<ows:Title>T &amp; Co</ows:Title>');
    expect(xml).toContain(`<Name>${NAME}</Name>`);
    expect(xml).toContain('<Title>Roads &lt;1&gt;</Title>');
    expect(xml).toContain('<ows:LowerCorner>-80 38</ows:LowerCorner>');
    expect(xml).toContain('ImplementsTransactionalWFS');
    expect(xml).not.toContain('ows:Post');
    expect(xml).toMatch(/XMLEncoding"><ows:NoValues\/><ows:DefaultValue>FALSE/);
    expect(xml).toMatch(/ImplementsBasicWFS"><ows:NoValues\/><ows:DefaultValue>FALSE/);
    expect(xml).toContain('xmlns:gg="https://gratisgis.org/ogc"');
  });

  it('describes a feature type with typed properties and a geometry property', () => {
    const xsd = buildDescribe([{ local, schema, geometryType: 'esriGeometryPolyline' }]);
    expect(xsd).toContain(`<xs:element name="${local}" type="gg:${local}Type" substitutionGroup="gml:AbstractFeature"/>`);
    expect(xsd).toContain('name="geometry" type="gml:MultiCurvePropertyType"');
    expect(xsd).toContain('name="lanes" type="xs:long"');
    expect(xsd).toContain('name="open" type="xs:boolean"');
    expect(xsd).toContain('name="built" type="xs:dateTime"');
  });

  const input = (over: Partial<FeatureCollectionInput> = {}): FeatureCollectionInput => ({
    local,
    schema,
    geometryType: 'esriGeometryPolyline',
    rows: [
      {
        oid: 7,
        attributes: { OBJECTID: 7, name: 'A & B <x>', lanes: 2, open: 1, built: Date.UTC(2020, 0, 2) },
        geojson: { type: 'LineString', coordinates: [[-79.5, 38.5], [-79.4, 38.6]] },
      },
    ],
    fields: schema.fields.filter((f) => f.kind !== 'globalid'),
    srs: parseSrsName('urn:ogc:def:crs:EPSG::4326'),
    numberMatched: 9,
    next: 'https://x.test/api/ogc/wfs?a=1&STARTINDEX=1',
    timestamp: '2026-12-16T00:00:00.000Z',
    ...over,
  });

  it('writes GML 3.2 with escaped values, promoted multi geometry, latitude first for the URN form and a next link', () => {
    const xml = buildFeatureCollection(input());
    expect(xml).toContain('numberMatched="9" numberReturned="1"');
    expect(xml).toContain('next="https://x.test/api/ogc/wfs?a=1&amp;STARTINDEX=1"');
    expect(xml).toContain(`<gg:${local} gml:id="${local}.7">`);
    expect(xml).toContain('<gg:name>A &amp; B &lt;x&gt;</gg:name>');
    expect(xml).toContain('<gg:open>true</gg:open>');
    expect(xml).toContain('<gg:built>2020-01-02T00:00:00.000Z</gg:built>');
    expect(xml).toContain('<gml:MultiCurve');
    expect(xml).toContain('38.5 -79.5 38.6 -79.4');
  });

  it('writes well-formed XML in every document', () => {
    const caps = buildCapabilities({ endpoint: 'https://x.test/w?a=1&b=2', title: 'T', layers: [{ name: NAME, title: 'R', description: 'a<b', bbox: null }] });
    expect(parseOgcXml(caps).local).toBe('WFS_Capabilities');
    expect(parseOgcXml(buildDescribe([{ local, schema, geometryType: 'esriGeometryPoint' }])).local).toBe('schema');
    expect(parseOgcXml(buildFeatureCollection(input())).local).toBe('FeatureCollection');
    expect(parseOgcXml(buildHits(1, 't')).local).toBe('FeatureCollection');
  });

  it('writes nil for missing values and geometry', () => {
    const xml = buildFeatureCollection(input({ rows: [{ oid: 1, attributes: { OBJECTID: 1 }, geojson: null }] }));
    expect(xml).toContain('<gg:name xsi:nil="true"/>');
    expect(xml).toContain('<gg:geometry xsi:nil="true"/>');
  });

  it('writes GeoJSON with x,y coordinates and typed values', () => {
    const j = JSON.parse(buildGeoJson(input({ next: null }))) as { features: Array<{ id: string; geometry: unknown; properties: Record<string, unknown> }>; numberMatched: number };
    expect(j.numberMatched).toBe(9);
    expect(j.features[0]!.id).toBe(`${local}.7`);
    expect(j.features[0]!.geometry).toEqual({ type: 'LineString', coordinates: [[-79.5, 38.5], [-79.4, 38.6]] });
    expect(j.features[0]!.properties).toMatchObject({ name: 'A & B <x>', lanes: 2, open: true });
  });

  it('says unknown for a page that was not counted', () => {
    expect(buildFeatureCollection(input({ numberMatched: null }))).toContain('numberMatched="unknown"');
    expect(JSON.parse(buildGeoJson(input({ numberMatched: null }))) as object).not.toHaveProperty('numberMatched');
  });

  it('writes a geometry GML cannot carry as nil instead of failing the page', () => {
    const odd = { type: 'GeometryCollection', geometries: [] };
    const xml = buildFeatureCollection(input({ rows: [{ oid: 2, attributes: { OBJECTID: 2 }, geojson: odd }] }));
    expect(xml).toContain('<gg:geometry xsi:nil="true"/>');
    expect(xml).toContain('numberReturned="1"');
  });

  it('writes a hits answer with no members', () => {
    expect(buildHits(42, 't')).toContain('numberMatched="42" numberReturned="0"');
  });

  it('promotes single geometries only for line and polygon layers', () => {
    expect(promoteGeometry({ type: 'LineString', coordinates: [[0, 0], [1, 1]] }, 'esriGeometryPolyline')?.type).toBe('MultiLineString');
    expect(promoteGeometry({ type: 'Polygon', coordinates: [] }, 'esriGeometryPolygon')?.type).toBe('MultiPolygon');
    expect(promoteGeometry({ type: 'Point', coordinates: [0, 0] }, 'esriGeometryPoint')?.type).toBe('Point');
    expect(promoteGeometry(null, 'esriGeometryPoint')).toBeNull();
  });

  it('reads output formats', () => {
    expect(readFormat(undefined)).toBe('gml');
    expect(readFormat('text/xml; subtype=gml/3.2')).toBe('gml');
    expect(readFormat('application/json')).toBe('geojson');
  });
});
