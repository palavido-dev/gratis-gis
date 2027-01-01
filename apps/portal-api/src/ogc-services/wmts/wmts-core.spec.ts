// SPDX-License-Identifier: AGPL-3.0-or-later
import { OgcServiceError } from '../ogc-exception.js';
import { parseOgcXml } from '../ogc-xml.js';
import { buildCapabilities, parseKvp, readBbox4326, tileCoords } from './wmts-core.js';

const ITEM = '0a1b2c3d-1111-4222-8333-444455556666';
const NAME = `gg:L${ITEM}__roads`;

const base = { SERVICE: 'WMTS', REQUEST: 'GetTile', LAYER: NAME, STYLE: 'default', FORMAT: 'image/png', TILEMATRIXSET: 'WebMercatorQuad', TILEMATRIX: '3', TILEROW: '2', TILECOL: '5' };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof OgcServiceError) return e.code;
    throw e;
  }
  return 'none';
}

describe('buildCapabilities', () => {
  const xml = buildCapabilities({
    endpoint: 'https://portal.example/api/ogc/wmts',
    title: 'GratisGIS & friends',
    layers: [{ name: NAME, title: 'Roads <main>', description: 'Streets', bbox: [-80, 38, -79, 39] }],
  });
  const root = parseOgcXml(xml);

  it('is well formed, and escapes titles', () => {
    expect(root.local).toBe('Capabilities');
    expect(xml).toContain('GratisGIS &amp; friends');
    expect(xml).toContain('Roads &lt;main&gt;');
  });
  it('lists the layer, the tile matrix set and 23 zoom levels', () => {
    const contents = root.children.find((c) => c.local === 'Contents')!;
    expect(contents.children.filter((c) => c.local === 'Layer')).toHaveLength(1);
    const tms = contents.children.find((c) => c.local === 'TileMatrixSet')!;
    expect(tms.children.filter((c) => c.local === 'TileMatrix')).toHaveLength(23);
  });
  it('gives each layer a REST template and the layer name as an identifier', () => {
    expect(xml).toContain(`<ows:Identifier>${NAME}</ows:Identifier>`);
    expect(xml).toContain(`template="https://portal.example/api/ogc/wmts/tile/${NAME}/{Style}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.png"`);
    expect(xml).toContain('<ows:LowerCorner>-80 38</ows:LowerCorner>');
  });
  it('uses the whole world when a layer has no bbox', () => {
    const w = buildCapabilities({ endpoint: 'https://x/wmts', title: 't', layers: [{ name: NAME, title: 't', description: '', bbox: null }] });
    expect(w).toContain('<ows:LowerCorner>-180 -85.0511287798</ows:LowerCorner>');
  });
  it('zoom 0 covers the world with one 256 px tile', () => {
    expect(xml).toContain('<ScaleDenominator>559082264.0287178</ScaleDenominator><TopLeftCorner>-20037508.342789244 20037508.342789244</TopLeftCorner>');
  });
});

describe('parseKvp', () => {
  it('reads GetCapabilities and GetTile, with any key case', () => {
    expect(parseKvp({ service: 'wmts', request: 'getcapabilities' })).toEqual({ op: 'GetCapabilities' });
    expect(parseKvp(base)).toEqual({ op: 'GetTile', layer: NAME, z: 3, row: 2, col: 5 });
    expect(parseKvp(Object.fromEntries(Object.entries(base).map(([k, v]) => [k.toLowerCase(), v])))).toMatchObject({ z: 3 });
  });
  it('answers the OGC codes', () => {
    expect(code(() => parseKvp({}))).toBe('MissingParameterValue');
    expect(code(() => parseKvp({ ...base, SERVICE: 'WMS' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, REQUEST: 'GetFeatureInfo' }))).toBe('OperationNotSupported');
    expect(code(() => parseKvp({ ...base, TILEMATRIXSET: 'Other' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, FORMAT: 'image/jpeg' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, STYLE: 'fancy' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, VERSION: '2.0.0' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, TILEROW: '-1' }))).toBe('InvalidParameterValue');
    expect(code(() => parseKvp({ ...base, TILEROW: '8' }))).toBe('TileOutOfRange');
    expect(code(() => parseKvp({ ...base, TILEMATRIX: '23' }))).toBe('TileOutOfRange');
    const { LAYER: _l, ...noLayer } = base;
    expect(code(() => parseKvp(noLayer))).toBe('MissingParameterValue');
  });
  it('treats an empty STYLE as the default', () => {
    expect(parseKvp({ ...base, STYLE: '' })).toMatchObject({ op: 'GetTile' });
  });
  it('ignores a repeated parameter after the first and non-string values', () => {
    expect(parseKvp({ ...base, TILEROW: ['2', '9'], extra: { a: 1 } })).toMatchObject({ row: 2 });
  });
});

describe('helpers', () => {
  it('validates stored bounding boxes', () => {
    expect(readBbox4326([-80, 38, -79, 39])).toEqual([-80, 38, -79, 39]);
    expect(readBbox4326([-80, 38, -79])).toBeNull();
    expect(readBbox4326([-80, 38, -81, 39])).toBeNull();
    expect(readBbox4326([-200, 38, 0, 39])).toBeNull();
    expect(readBbox4326(['a', 1, 2, 3])).toBeNull();
  });
  it('checks tile coordinates against the matrix', () => {
    expect(tileCoords('L', '0', '0', '0')).toMatchObject({ z: 0, row: 0, col: 0 });
    expect(code(() => tileCoords('L', '0', '1', '0'))).toBe('TileOutOfRange');
  });
});

describe('capabilities of a cut list', () => {
  it('says in the service description that the list is cut', () => {
    const xml = buildCapabilities({ endpoint: 'https://x/ogc/wmts', title: 'T', layers: [], truncated: true });
    expect(xml).toContain('Showing the 1,000 most recently updated layers.');
    expect(buildCapabilities({ endpoint: 'https://x/ogc/wmts', title: 'T', layers: [] })).not.toContain('Showing the 1,000');
  });
});
