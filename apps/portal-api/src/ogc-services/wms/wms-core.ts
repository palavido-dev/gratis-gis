// SPDX-License-Identifier: AGPL-3.0-or-later
import type { EsriField } from '../../featureserver/esri-fields.js';
import { OgcServiceError } from '../ogc-exception.js';
import { escapeXml } from '../ogc-xml.js';
import type { DrawGeometry } from '../render/map-render.js';
import type { WmtsLayerInfo } from '../wmts/wmts-core.js';

/**
 * WMS 1.3.0 and 1.1.1 documents and request parsing. Pure: no database,
 * no HTTP. GetCapabilities, GetMap, GetFeatureInfo and GetLegendGraphic.
 */

export type WmsVersion = '1.3.0' | '1.1.1';

/** Size limits for one image. The public service gets the smaller ones. */
export interface WmsLimits {
  maxSide: number;
  maxPixels: number;
  /** Most layers one request may draw or query. */
  maxLayers: number;
  /** Most features one layer contributes to one image. More are left off the picture. */
  maxFeatures: number;
}
export const SIGNED_IN_LIMITS: WmsLimits = { maxSide: 4096, maxPixels: 8_000_000, maxLayers: 10, maxFeatures: 10_000 };
export const PUBLIC_LIMITS: WmsLimits = { maxSide: 2048, maxPixels: 4_000_000, maxLayers: 4, maxFeatures: 5_000 };
/** Most features GetFeatureInfo returns. */
export const MAX_FEATURE_COUNT = 50;
/** How far from the clicked pixel a feature still counts, in pixels. */
export const CLICK_TOLERANCE_PX = 5;

export interface WmsCrs {
  epsg: number;
  /** Axis order of BBOX: latitude first (1.3.0 with EPSG:4326 and kin). */
  latFirst: boolean;
  /** The name as the client sent it. */
  name: string;
}

export interface MapParams {
  version: WmsVersion;
  layers: string[];
  crs: WmsCrs;
  /** In x,y order whatever the axis order of the request. */
  bbox: [number, number, number, number];
  width: number;
  height: number;
  format: 'png' | 'jpeg';
  transparent: boolean;
  background: string;
}

export type InfoFormat = 'text/plain' | 'text/html' | 'application/json';

export type WmsRequest =
  | { op: 'GetCapabilities'; version: WmsVersion }
  | ({ op: 'GetMap' } & MapParams)
  | { op: 'GetFeatureInfo'; map: MapParams; queryLayers: string[]; infoFormat: InfoFormat; featureCount: number; i: number; j: number }
  | { op: 'GetLegendGraphic'; version: WmsVersion; layer: string; width: number; height: number };

const fail = (code: ConstructorParameters<typeof OgcServiceError>[0], msg: string, loc?: string) => new OgcServiceError(code, msg, loc);

function lowerKeys(query: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(query)) {
    const first = Array.isArray(v) ? v[0] : v;
    if (typeof first === 'string' && !out.has(k.toLowerCase())) out.set(k.toLowerCase(), first);
  }
  return out;
}

function readVersion(raw: string | undefined, strict: boolean): WmsVersion {
  const v = raw?.trim();
  if (v === undefined || v === '') return '1.3.0';
  if (v === '1.3.0' || v === '1.3') return '1.3.0';
  if (v === '1.1.1') return '1.1.1';
  // Capabilities negotiate (answer with the nearest we speak); anything else must name a version we have.
  if (!strict) return /^1\.[0-2]/.test(v) ? '1.1.1' : '1.3.0';
  throw fail('InvalidParameterValue', 'Supported WMS versions are 1.3.0 and 1.1.1', 'VERSION');
}

const LAT_FIRST = new Set([4326, 4269, 4258]);

/** `EPSG:n`, `CRS:84` and the OGC URN form. */
export function parseCrs(raw: string | undefined, version: WmsVersion): WmsCrs {
  const name = (raw ?? '').trim();
  if (name === '') throw fail('MissingParameterValue', version === '1.3.0' ? 'CRS is required' : 'SRS is required', version === '1.3.0' ? 'CRS' : 'SRS');
  const upper = name.toUpperCase();
  if (upper === 'CRS:84') return { epsg: 4326, latFirst: false, name };
  const m = /^(?:EPSG:|URN:OGC:DEF:CRS:EPSG::)(\d{1,6})$/.exec(upper);
  if (!m) throw fail('InvalidCRS', `The coordinate system ${name} is not supported`, version === '1.3.0' ? 'CRS' : 'SRS');
  let epsg = Number(m[1]);
  // The old Web Mercator codes mean EPSG:3857.
  if (epsg === 900913 || epsg === 102100 || epsg === 102113) epsg = 3857;
  return { epsg, latFirst: version === '1.3.0' && LAT_FIRST.has(epsg), name };
}

function intIn(raw: string | undefined, name: string, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') throw fail('MissingParameterValue', `${name} is required`, name);
  if (!/^\d{1,9}$/.test(raw.trim())) throw fail('InvalidParameterValue', `${name} must be a whole number`, name);
  const n = Number(raw.trim());
  if (n < min || n > max) throw fail('InvalidParameterValue', `${name} must be from ${min} to ${max}`, name);
  return n;
}

function bboxOf(raw: string | undefined, crs: WmsCrs): [number, number, number, number] {
  if (raw === undefined || raw.trim() === '') throw fail('MissingParameterValue', 'BBOX is required', 'BBOX');
  const parts = raw.split(',').map((s) => s.trim());
  const n = parts.map((s) => (s === '' ? NaN : Number(s)));
  if (parts.length !== 4 || n.some((v) => !Number.isFinite(v))) throw fail('InvalidParameterValue', 'BBOX is four numbers: minx,miny,maxx,maxy', 'BBOX');
  const [a, b, c, d] = n as [number, number, number, number];
  const [minx, miny, maxx, maxy] = crs.latFirst ? [b, a, d, c] : [a, b, c, d];
  if (!(minx < maxx) || !(miny < maxy)) throw fail('InvalidParameterValue', 'BBOX minimum must be smaller than its maximum', 'BBOX');
  return [minx, miny, maxx, maxy];
}

function layerList(raw: string | undefined, name: string, max: number): string[] {
  const list = (raw ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (list.length === 0) throw fail('MissingParameterValue', `${name} is required`, name);
  if (list.length > max) throw fail('InvalidParameterValue', `At most ${max} layers per request`, name);
  return list;
}

/** Default style only. Several layers may leave STYLES empty or send one value each. */
function checkStyles(raw: string | undefined, layerCount: number): void {
  if (raw === undefined || raw.trim() === '') return;
  const styles = raw.split(',').map((s) => s.trim());
  if (styles.length !== layerCount) throw fail('InvalidParameterValue', 'STYLES needs one value for each layer, or none', 'STYLES');
  for (const s of styles) {
    if (s !== '' && s.toLowerCase() !== 'default') throw fail('StyleNotDefined', `The style ${s} does not exist. Use default`, 'STYLES');
  }
}

/** `formatOptional`: GetFeatureInfo carries the map's parameters, but FORMAT only matters to GetMap, so clients may leave it out. */
function readMapParams(q: Map<string, string>, version: WmsVersion, limits: WmsLimits, formatOptional = false): MapParams {
  for (const k of ['sld', 'sld_body', 'remote_ows_type', 'remote_ows_url']) {
    if (q.has(k)) throw fail('OptionNotSupported', 'Styling with SLD is not supported', k.toUpperCase());
  }
  const layers = layerList(q.get('layers'), 'LAYERS', limits.maxLayers);
  checkStyles(q.get('styles'), layers.length);
  const crs = parseCrs(version === '1.3.0' ? (q.get('crs') ?? q.get('srs')) : (q.get('srs') ?? q.get('crs')), version);
  const bbox = bboxOf(q.get('bbox'), crs);
  const width = intIn(q.get('width'), 'WIDTH', 1, limits.maxSide);
  const height = intIn(q.get('height'), 'HEIGHT', 1, limits.maxSide);
  if (width * height > limits.maxPixels) throw fail('InvalidParameterValue', `The image may have at most ${limits.maxPixels} pixels`, 'WIDTH');
  const fmt = (q.get('format') ?? (formatOptional ? 'image/png' : '')).trim().toLowerCase();
  if (fmt === '') throw fail('MissingParameterValue', 'FORMAT is required', 'FORMAT');
  const format = fmt.startsWith('image/png') ? 'png' : fmt === 'image/jpeg' || fmt === 'image/jpg' ? 'jpeg' : null;
  if (!format) throw fail('InvalidFormat', `The format ${q.get('format')} is not supported. Use image/png or image/jpeg`, 'FORMAT');
  const t = (q.get('transparent') ?? 'false').trim().toLowerCase();
  if (t !== 'true' && t !== 'false') throw fail('InvalidParameterValue', 'TRANSPARENT is TRUE or FALSE', 'TRANSPARENT');
  const bg = (q.get('bgcolor') ?? '0xFFFFFF').trim();
  if (!/^0x[0-9a-fA-F]{6}$/.test(bg)) throw fail('InvalidParameterValue', 'BGCOLOR is 0xRRGGBB', 'BGCOLOR');
  return { version, layers, crs, bbox, width, height, format, transparent: t === 'true', background: `#${bg.slice(2).toLowerCase()}` };
}

function readInfoFormat(raw: string | undefined): InfoFormat {
  const v = (raw ?? 'text/plain').trim().toLowerCase();
  if (v === 'text/plain' || v === 'text/html') return v;
  if (v === 'application/json' || v === 'application/geo+json') return 'application/json';
  throw fail('InvalidFormat', `The info format ${raw} is not supported. Use text/plain, text/html or application/json`, 'INFO_FORMAT');
}

/** Read and validate a KVP request. Throws OgcServiceError with the right WMS code. */
export function parseKvp(query: Record<string, unknown>, limits: WmsLimits): WmsRequest {
  const q = lowerKeys(query);
  const service = q.get('service');
  // WMS 1.1.1 clients may leave SERVICE out of GetMap, but a wrong value is an error.
  if (service !== undefined && service.toUpperCase() !== 'WMS') throw fail('InvalidParameterValue', 'SERVICE must be WMS', 'SERVICE');
  const request = q.get('request');
  if (request === undefined || request.trim() === '') throw fail('MissingParameterValue', 'REQUEST is required', 'REQUEST');
  const op = request.trim().toLowerCase();
  const rawVersion = q.get('version') ?? q.get('wmtver');
  if (op === 'getcapabilities' || op === 'capabilities') {
    if (service === undefined) throw fail('MissingParameterValue', 'SERVICE is required', 'SERVICE');
    return { op: 'GetCapabilities', version: readVersion(rawVersion, false) };
  }
  const version = readVersion(rawVersion, true);
  if (op === 'getmap' || op === 'map') return { op: 'GetMap', ...readMapParams(q, version, limits) };
  if (op === 'getfeatureinfo') {
    const map = readMapParams(q, version, limits, true);
    const queryLayers = layerList(q.get('query_layers'), 'QUERY_LAYERS', limits.maxLayers);
    for (const l of queryLayers) {
      if (!map.layers.includes(l)) throw fail('LayerNotQueryable', `${l} is not among the layers of the map`, 'QUERY_LAYERS');
    }
    const iRaw = q.get('i') ?? q.get('x');
    const jRaw = q.get('j') ?? q.get('y');
    if (iRaw === undefined || jRaw === undefined) throw fail('MissingParameterValue', version === '1.3.0' ? 'I and J are required' : 'X and Y are required', 'I');
    const i = Number(iRaw);
    const j = Number(jRaw);
    if (!Number.isInteger(i) || !Number.isInteger(j) || i < 0 || j < 0 || i >= map.width || j >= map.height) throw fail('InvalidPoint', 'The point is outside the image', 'I');
    const fc = q.get('feature_count');
    let featureCount = 1;
    if (fc !== undefined && fc.trim() !== '') {
      if (!/^\d{1,4}$/.test(fc.trim()) || Number(fc) < 1) throw fail('InvalidParameterValue', 'FEATURE_COUNT must be a whole number from 1', 'FEATURE_COUNT');
      featureCount = Math.min(Number(fc), MAX_FEATURE_COUNT);
    }
    return { op: 'GetFeatureInfo', map, queryLayers, infoFormat: readInfoFormat(q.get('info_format')), featureCount, i, j };
  }
  if (op === 'getlegendgraphic') {
    const layer = (q.get('layer') ?? '').trim();
    if (layer === '') throw fail('MissingParameterValue', 'LAYER is required', 'LAYER');
    const fmt = (q.get('format') ?? 'image/png').trim().toLowerCase();
    if (!fmt.startsWith('image/png')) throw fail('InvalidFormat', 'The legend is image/png', 'FORMAT');
    const w = q.get('width');
    const h = q.get('height');
    return {
      op: 'GetLegendGraphic',
      version,
      layer,
      width: w !== undefined && w.trim() !== '' ? intIn(w, 'WIDTH', 8, 256) : 24,
      height: h !== undefined && h.trim() !== '' ? intIn(h, 'HEIGHT', 8, 256) : 24,
    };
  }
  throw fail('OperationNotSupported', `${request} is not supported`, 'REQUEST');
}

export interface WmsCapabilitiesInput {
  version: WmsVersion;
  /** Absolute URL of the endpoint, no query string. */
  endpoint: string;
  title: string;
  layers: WmtsLayerInfo[];
  limits: WmsLimits;
}

const GETMAP_FORMATS = ['image/png', 'image/jpeg'];
const INFO_FORMATS = ['text/plain', 'text/html', 'application/json'];

function legendUrl(endpoint: string, version: WmsVersion, name: string): string {
  return `${endpoint}?SERVICE=WMS&VERSION=${version}&REQUEST=GetLegendGraphic&FORMAT=image/png&LAYER=${encodeURIComponent(name)}`;
}

export function buildCapabilities(input: WmsCapabilitiesInput): string {
  const v13 = input.version === '1.3.0';
  const ep = escapeXml(input.endpoint);
  const link = `<OnlineResource xmlns:xlink="http://www.w3.org/1999/xlink" xlink:type="simple" xlink:href="${ep}?"/>`;
  const dcp = `<DCPType><HTTP><Get>${link}</Get></HTTP></DCPType>`;
  const op = (name: string, formats: string[]): string => `<${name}>${formats.map((f) => `<Format>${f}</Format>`).join('')}${dcp}</${name}>`;
  const legendOp = v13
    ? `<sld:GetLegendGraphic xmlns:sld="http://www.opengis.net/sld"><Format>image/png</Format>${dcp}</sld:GetLegendGraphic>`
    : `<GetLegendGraphic><Format>image/png</Format>${dcp}</GetLegendGraphic>`;
  const crsList = v13 ? ['EPSG:4326', 'EPSG:3857', 'CRS:84'] : ['EPSG:4326', 'EPSG:3857'];
  const crsXml = crsList.map((c) => `<${v13 ? 'CRS' : 'SRS'}>${c}</${v13 ? 'CRS' : 'SRS'}>`).join('');
  const children = input.layers
    .map((l) => {
      const [w, s, e, n] = l.bbox ?? [-180, -90, 180, 90];
      const bbox = v13
        ? `<EX_GeographicBoundingBox><westBoundLongitude>${w}</westBoundLongitude><eastBoundLongitude>${e}</eastBoundLongitude><southBoundLatitude>${s}</southBoundLatitude><northBoundLatitude>${n}</northBoundLatitude></EX_GeographicBoundingBox>` +
          `<BoundingBox CRS="CRS:84" minx="${w}" miny="${s}" maxx="${e}" maxy="${n}"/>`
        : `<LatLonBoundingBox minx="${w}" miny="${s}" maxx="${e}" maxy="${n}"/>`;
      const url = escapeXml(legendUrl(input.endpoint, input.version, l.name));
      return (
        `<Layer queryable="${l.queryable === false ? 0 : 1}" opaque="0"><Name>${escapeXml(l.name)}</Name><Title>${escapeXml(l.title)}</Title>` +
        (l.description !== '' ? `<Abstract>${escapeXml(l.description)}</Abstract>` : '') +
        bbox +
        `<Style><Name>default</Name><Title>Default</Title><LegendURL width="24" height="24"><Format>image/png</Format>` +
        `<OnlineResource xmlns:xlink="http://www.w3.org/1999/xlink" xlink:type="simple" xlink:href="${url}"/></LegendURL></Style></Layer>`
      );
    })
    .join('');
  const root =
    `<Layer><Title>${escapeXml(input.title)}</Title>${crsXml}` +
    (v13
      ? `<EX_GeographicBoundingBox><westBoundLongitude>-180</westBoundLongitude><eastBoundLongitude>180</eastBoundLongitude><southBoundLatitude>-90</southBoundLatitude><northBoundLatitude>90</northBoundLatitude></EX_GeographicBoundingBox>`
      : `<LatLonBoundingBox minx="-180" miny="-90" maxx="180" maxy="90"/>`) +
    children +
    `</Layer>`;
  const request =
    `<Request>${op('GetCapabilities', ['text/xml'])}${op('GetMap', GETMAP_FORMATS)}${op('GetFeatureInfo', INFO_FORMATS)}${legendOp}</Request>` +
    `<Exception><Format>${v13 ? 'XML' : 'application/vnd.ogc.se_xml'}</Format></Exception>`;
  const service =
    `<Service><Name>${v13 ? 'WMS' : 'OGC:WMS'}</Name><Title>${escapeXml(input.title)}</Title>${link}` +
    (v13 ? `<LayerLimit>${input.limits.maxLayers}</LayerLimit><MaxWidth>${input.limits.maxSide}</MaxWidth><MaxHeight>${input.limits.maxSide}</MaxHeight>` : '') +
    `</Service>`;
  if (v13) {
    return (
      `<?xml version="1.0" encoding="UTF-8"?>\n<WMS_Capabilities version="1.3.0" xmlns="http://www.opengis.net/wms" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `${service}<Capability>${request}${root}</Capability></WMS_Capabilities>\n`
    );
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<WMT_MS_Capabilities version="1.1.1">${service}<Capability>${request}${root}</Capability></WMT_MS_Capabilities>\n`;
}

export interface InfoLayer {
  name: string;
  title: string;
  fields: EsriField[];
  rows: Array<{ oid: number; attributes: Record<string, string | number | null>; geojson: unknown }>;
}

function infoValue(f: EsriField, v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (f.kind === 'date' && typeof v === 'number') return new Date(v).toISOString();
  if (f.kind === 'boolean') return v === 1 ? 'true' : 'false';
  return String(v);
}

/** The GetFeatureInfo answer in the requested format. */
export function buildFeatureInfo(format: InfoFormat, layers: InfoLayer[]): string {
  if (format === 'application/json') {
    const features = layers.flatMap((l) =>
      l.rows.map((r) => {
        const properties: Record<string, unknown> = {};
        for (const f of l.fields) {
          const v = r.attributes[f.name] ?? null;
          properties[f.name] = v === null ? null : f.kind === 'boolean' ? v === 1 : f.kind === 'date' && typeof v === 'number' ? new Date(v).toISOString() : v;
        }
        return { type: 'Feature', id: `${l.name.replace(/^gg:/, '')}.${r.oid}`, geometry: r.geojson ?? null, properties };
      }),
    );
    return JSON.stringify({ type: 'FeatureCollection', features });
  }
  if (format === 'text/html') {
    const body = layers
      .map((l) => {
        const rows = l.rows
          .map((r) => `<table border="1"><caption>${escapeXml(l.title)} ${r.oid}</caption>${l.fields.map((f) => `<tr><th>${escapeXml(f.alias || f.name)}</th><td>${escapeXml(infoValue(f, r.attributes[f.name]))}</td></tr>`).join('')}</table>`)
          .join('');
        return rows === '' ? `<p>${escapeXml(l.title)}: no features</p>` : rows;
      })
      .join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Feature info</title></head><body>${body}</body></html>\n`;
  }
  const text = layers
    .map((l) => {
      if (l.rows.length === 0) return `Layer '${l.title}': no features`;
      return l.rows
        .map((r) => `Layer '${l.title}' feature ${r.oid}\n${l.fields.map((f) => `  ${f.name} = ${infoValue(f, r.attributes[f.name])}`).join('\n')}`)
        .join('\n\n');
    })
    .join('\n\n');
  return `${text}\n`;
}

/** A small sample geometry for the legend swatch, in a 0..100 box. */
export function legendGeometry(geometryType: string | null): DrawGeometry {
  if (geometryType === 'esriGeometryPoint') return { type: 'Point', coordinates: [50, 50] };
  if (geometryType === 'esriGeometryPolyline') return { type: 'LineString', coordinates: [[12, 15], [45, 70], [88, 85]] };
  return { type: 'Polygon', coordinates: [[[12, 12], [88, 12], [88, 88], [12, 88], [12, 12]]] };
}
