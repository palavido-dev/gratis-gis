// SPDX-License-Identifier: AGPL-3.0-or-later
import { esriSchema } from '../../featureserver/esri-fields.js';
import { OgcServiceError } from '../ogc-exception.js';
import { parseOgcXml } from '../ogc-xml.js';
import {
  buildCapabilities,
  buildFeatureInfo,
  legendGeometry,
  parseCrs,
  parseKvp,
  PUBLIC_LIMITS,
  SIGNED_IN_LIMITS,
  type InfoLayer,
} from './wms-core.js';

const NAME = 'gg:L0a1b2c3d-1111-4222-8333-444455556666__roads';
const map = { service: 'WMS', request: 'GetMap', version: '1.3.0', layers: NAME, styles: '', crs: 'EPSG:3857', bbox: '0,0,1000,500', width: '200', height: '100', format: 'image/png' };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof OgcServiceError) return e.code;
    throw e;
  }
  return 'none';
}

describe('parseCrs and axis order', () => {
  it('is latitude first for EPSG:4326 in 1.3.0 only', () => {
    expect(parseCrs('EPSG:4326', '1.3.0')).toMatchObject({ epsg: 4326, latFirst: true });
    expect(parseCrs('EPSG:4326', '1.1.1')).toMatchObject({ epsg: 4326, latFirst: false });
    expect(parseCrs('CRS:84', '1.3.0')).toMatchObject({ epsg: 4326, latFirst: false });
    expect(parseCrs('EPSG:3857', '1.3.0')).toMatchObject({ epsg: 3857, latFirst: false });
    expect(parseCrs('EPSG:900913', '1.3.0').epsg).toBe(3857);
  });
  it('refuses anything else with InvalidCRS or MissingParameterValue', () => {
    expect(code(() => parseCrs('WGS84', '1.3.0'))).toBe('InvalidCRS');
    expect(code(() => parseCrs('EPSG:1;DROP', '1.3.0'))).toBe('InvalidCRS');
    expect(code(() => parseCrs(undefined, '1.3.0'))).toBe('MissingParameterValue');
  });
});

describe('parseKvp', () => {
  it('reads GetMap and reorders a latitude-first bbox to x,y', () => {
    const r = parseKvp({ ...map, crs: 'EPSG:4326', bbox: '38,-80,39,-79', transparent: 'TRUE', bgcolor: '0xFF0000', format: 'image/jpeg' }, SIGNED_IN_LIMITS);
    expect(r).toMatchObject({ op: 'GetMap', bbox: [-80, 38, -79, 39], width: 200, height: 100, format: 'jpeg', transparent: true, background: '#ff0000' });
  });
  it('keeps lon/lat in 1.1.1 with SRS', () => {
    const { crs: _c, ...rest } = map;
    const r = parseKvp({ ...rest, version: '1.1.1', srs: 'EPSG:4326', bbox: '-80,38,-79,39' }, SIGNED_IN_LIMITS);
    expect(r).toMatchObject({ op: 'GetMap', bbox: [-80, 38, -79, 39], version: '1.1.1' });
  });
  it('negotiates capabilities versions and refuses others for the rest', () => {
    expect(parseKvp({ service: 'WMS', request: 'GetCapabilities' }, SIGNED_IN_LIMITS)).toEqual({ op: 'GetCapabilities', version: '1.3.0' });
    expect(parseKvp({ service: 'WMS', request: 'GetCapabilities', version: '1.1.0' }, SIGNED_IN_LIMITS)).toEqual({ op: 'GetCapabilities', version: '1.1.1' });
    expect(code(() => parseKvp({ ...map, version: '2.0.0' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
  });
  it('enforces size limits, the public ones being smaller', () => {
    expect(code(() => parseKvp({ ...map, width: '5000' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, width: '2049', height: '10' }, PUBLIC_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, width: '2048', height: '2048' }, PUBLIC_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, width: '0' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
  });
  it('answers the right OGC code for each bad parameter', () => {
    expect(code(() => parseKvp({ ...map, format: 'image/gif' }, SIGNED_IN_LIMITS))).toBe('InvalidFormat');
    expect(code(() => parseKvp({ ...map, styles: 'fancy' }, SIGNED_IN_LIMITS))).toBe('StyleNotDefined');
    expect(code(() => parseKvp({ ...map, styles: 'default' }, SIGNED_IN_LIMITS))).toBe('none');
    expect(code(() => parseKvp({ ...map, bbox: '5,5,1,1' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, bbox: '1,2,3' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, layers: '' }, SIGNED_IN_LIMITS))).toBe('MissingParameterValue');
    expect(code(() => parseKvp({ ...map, layers: Array.from({ length: 11 }, (_, i) => `a${i}`).join(',') }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, sld_body: '<x/>' }, SIGNED_IN_LIMITS))).toBe('OptionNotSupported');
    expect(code(() => parseKvp({ ...map, bgcolor: 'red' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, transparent: 'maybe' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...map, request: 'GetStyles' }, SIGNED_IN_LIMITS))).toBe('OperationNotSupported');
    expect(code(() => parseKvp({ ...map, service: 'WFS' }, SIGNED_IN_LIMITS))).toBe('InvalidParameterValue');
  });
  it('reads GetFeatureInfo with I and J, or X and Y in 1.1.1, and checks the point', () => {
    const q = { ...map, request: 'GetFeatureInfo', query_layers: NAME, i: '10', j: '20', info_format: 'text/html', feature_count: '500' };
    expect(parseKvp(q, SIGNED_IN_LIMITS)).toMatchObject({ op: 'GetFeatureInfo', i: 10, j: 20, infoFormat: 'text/html', featureCount: 50 });
    expect(parseKvp({ ...q, i: undefined, j: undefined, x: '3', y: '4' }, SIGNED_IN_LIMITS)).toMatchObject({ i: 3, j: 4 });
    expect(code(() => parseKvp({ ...q, i: '200' }, SIGNED_IN_LIMITS))).toBe('InvalidPoint');
    expect(code(() => parseKvp({ ...q, query_layers: 'other' }, SIGNED_IN_LIMITS))).toBe('LayerNotQueryable');
    expect(code(() => parseKvp({ ...q, info_format: 'application/vnd.ogc.gml' }, SIGNED_IN_LIMITS))).toBe('InvalidFormat');
    expect(code(() => parseKvp({ ...q, i: undefined }, SIGNED_IN_LIMITS))).toBe('MissingParameterValue');
  });
  it('lets GetFeatureInfo leave FORMAT out, which only GetMap needs', () => {
    const q = { ...map, request: 'GetFeatureInfo', query_layers: NAME, i: '10', j: '20', format: undefined };
    expect(parseKvp(q, SIGNED_IN_LIMITS)).toMatchObject({ op: 'GetFeatureInfo', i: 10, j: 20 });
    expect(code(() => parseKvp({ ...map, format: undefined }, SIGNED_IN_LIMITS))).toBe('MissingParameterValue');
  });
  it('reads GetLegendGraphic', () => {
    expect(parseKvp({ service: 'WMS', request: 'GetLegendGraphic', layer: NAME, format: 'image/png' }, SIGNED_IN_LIMITS)).toMatchObject({ op: 'GetLegendGraphic', layer: NAME, width: 24, height: 24 });
    expect(code(() => parseKvp({ service: 'WMS', request: 'GetLegendGraphic', format: 'image/png' }, SIGNED_IN_LIMITS))).toBe('MissingParameterValue');
  });
});

describe('capabilities', () => {
  const layers = [{ name: NAME, title: 'Roads & <paths>', description: 'x', bbox: [-80, 38, -79, 39] as [number, number, number, number] }];
  it('1.3.0 lists CRS, geographic boxes, a legend and the size limits', () => {
    const xml = buildCapabilities({ version: '1.3.0', endpoint: 'https://x.test/api/ogc/wms', title: 'T', layers, limits: SIGNED_IN_LIMITS });
    expect(parseOgcXml(xml).local).toBe('WMS_Capabilities');
    expect(xml).toContain('<CRS>EPSG:4326</CRS>');
    expect(xml).toContain('<CRS>CRS:84</CRS>');
    expect(xml).toContain('<Title>Roads &amp; &lt;paths&gt;</Title>');
    expect(xml).toContain('<westBoundLongitude>-80</westBoundLongitude>');
    expect(xml).toContain('<MaxWidth>4096</MaxWidth>');
    expect(xml).toContain('REQUEST=GetLegendGraphic');
    expect(xml).toContain('queryable="1"');
  });
  it('marks a layer that cannot be queried', () => {
    const xml = buildCapabilities({ version: '1.3.0', endpoint: 'https://x.test/api/public/ogc/wms', title: 'T', layers: layers.map((l) => ({ ...l, queryable: false })), limits: PUBLIC_LIMITS });
    expect(xml).toContain('queryable="0"');
    expect(xml).not.toContain('queryable="1"');
  });
  it('1.1.1 uses SRS, LatLonBoundingBox and its own exception format', () => {
    const xml = buildCapabilities({ version: '1.1.1', endpoint: 'https://x.test/api/public/ogc/wms', title: 'T', layers, limits: PUBLIC_LIMITS });
    expect(parseOgcXml(xml).local).toBe('WMT_MS_Capabilities');
    expect(xml).toContain('<SRS>EPSG:3857</SRS>');
    expect(xml).toContain('<LatLonBoundingBox minx="-80" miny="38" maxx="-79" maxy="39"/>');
    expect(xml).toContain('application/vnd.ogc.se_xml');
    expect(xml).not.toContain('MaxWidth');
  });
});

describe('feature info and legend', () => {
  const schema = esriSchema([{ name: 'name', type: 'string' }, { name: 'open', type: 'boolean' }]);
  const layer: InfoLayer = {
    name: 'L1',
    title: 'Roads',
    fields: schema.fields.filter((f) => f.kind !== 'globalid'),
    rows: [{ oid: 4, attributes: { OBJECTID: 4, name: 'A <b> & C', open: 1 }, geojson: { type: 'Point', coordinates: [1, 2] } }],
  };
  it('writes plain text, escaped HTML and JSON', () => {
    expect(buildFeatureInfo('text/plain', [layer])).toContain("Layer 'Roads' feature 4");
    expect(buildFeatureInfo('text/plain', [layer])).toContain('name = A <b> & C');
    const html = buildFeatureInfo('text/html', [layer]);
    expect(html).toContain('A &lt;b&gt; &amp; C');
    expect(html).not.toContain('<b>');
    const j = JSON.parse(buildFeatureInfo('application/json', [layer])) as { features: Array<{ id: string; properties: Record<string, unknown> }> };
    expect(j.features[0]).toMatchObject({ id: 'L1.4', properties: { name: 'A <b> & C', open: true } });
  });
  it('says so when nothing is under the click', () => {
    expect(buildFeatureInfo('text/plain', [{ ...layer, rows: [] }])).toContain('no features');
    expect(buildFeatureInfo('text/html', [{ ...layer, rows: [] }])).toContain('no features');
  });
  it('has a legend sample for each geometry type', () => {
    expect(legendGeometry('esriGeometryPoint').type).toBe('Point');
    expect(legendGeometry('esriGeometryPolyline').type).toBe('LineString');
    expect(legendGeometry('esriGeometryPolygon').type).toBe('Polygon');
  });
});
