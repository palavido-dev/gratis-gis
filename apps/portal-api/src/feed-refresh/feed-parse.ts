// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Reads the five feed formats into plain features. Pure: no network, no
// database. Nothing here trusts the source, so every reader checks
// shapes and drops what it cannot read instead of throwing a type error
// from deep inside.

import type { GeoJsonGeometry } from '@gratis-gis/engine';

import { parseXml, type XmlElement, type XmlValue } from '../admin/xml-walker.js';
import {
  FEED_MAX_FEATURES,
  setProp,
  type FeedFeature,
  type FeedFormat,
  type FeedOptions,
  type ParsedFeed,
} from './feed-types.js';

export class FeedParseError extends Error {}

type Position = [number, number];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function validPosition(p: unknown): p is number[] {
  return (
    Array.isArray(p) &&
    p.length >= 2 &&
    finite(p[0]) &&
    finite(p[1]) &&
    Math.abs(p[0]) <= 180 &&
    Math.abs(p[1]) <= 90
  );
}

/**
 * Keep a geometry only when it has the GeoJSON shape and every
 * position is a longitude and latitude. A feed with one broken shape
 * loses that shape, not the whole refresh.
 */
export function cleanGeometry(g: unknown): GeoJsonGeometry | null {
  if (!isRecord(g) || typeof g.type !== 'string') return null;
  const c = g.coordinates;
  const depth = (v: unknown, n: number): boolean =>
    n === 0 ? validPosition(v) : Array.isArray(v) && v.length > 0 && v.every((x) => depth(x, n - 1));
  switch (g.type) {
    case 'Point':
      return validPosition(c) ? ({ type: 'Point', coordinates: [c[0], c[1]] } as GeoJsonGeometry) : null;
    case 'MultiPoint':
    case 'LineString':
      return depth(c, 1) ? (g as unknown as GeoJsonGeometry) : null;
    case 'MultiLineString':
    case 'Polygon':
      return depth(c, 2) ? (g as unknown as GeoJsonGeometry) : null;
    case 'MultiPolygon':
      return depth(c, 3) ? (g as unknown as GeoJsonGeometry) : null;
    default:
      return null;
  }
}

function scalar(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // Nested values are stored as text rather than dropped.
  try {
    return JSON.stringify(v);
  } catch {
    return null;
  }
}

function collect(columns: Set<string>, properties: Record<string, unknown>): void {
  for (const k of Object.keys(properties)) columns.add(k);
}

function tooMany(count: number): FeedParseError {
  return new FeedParseError(
    `The feed has more than ${FEED_MAX_FEATURES.toLocaleString('en-US')} features. ` +
      'Use the import wizard for a source that large.',
  );
}

// GeoJSON and ArcGIS -------------------------------------------------

/** One ArcGIS-style or GeoJSON feature object into a feed feature. */
function geojsonFeature(f: unknown): FeedFeature | null {
  if (!isRecord(f)) return null;
  const props = isRecord(f.properties) ? f.properties : isRecord(f.attributes) ? f.attributes : {};
  const properties: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) setProp(properties, k, scalar(v));
  return { properties, geometry: cleanGeometry(f.geometry) };
}

export function parseGeoJson(text: string): ParsedFeed {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new FeedParseError('The response is not valid JSON.');
  }
  let list: unknown[];
  if (isRecord(doc) && doc.type === 'FeatureCollection' && Array.isArray(doc.features)) {
    list = doc.features;
  } else if (isRecord(doc) && doc.type === 'Feature') {
    list = [doc];
  } else if (Array.isArray(doc)) {
    list = doc;
  } else if (isRecord(doc) && isRecord(doc.error)) {
    // ArcGIS reports a failed query as 200 with an error body.
    const msg = typeof doc.error.message === 'string' ? doc.error.message : 'the service returned an error';
    throw new FeedParseError(`The service refused the query: ${msg}`);
  } else {
    throw new FeedParseError('The response is not a GeoJSON FeatureCollection.');
  }
  if (list.length > FEED_MAX_FEATURES) throw tooMany(list.length);
  const features: FeedFeature[] = [];
  const columns = new Set<string>();
  for (const f of list) {
    const feature = geojsonFeature(f);
    if (!feature) continue;
    collect(columns, feature.properties);
    features.push(feature);
  }
  return { features, columns: [...columns] };
}

// CSV ----------------------------------------------------------------

/** RFC 4180 reader: quotes, doubled quotes, newlines inside quotes. */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  // The delimiter is whichever of comma, semicolon and tab the header uses most.
  const headEnd = text.indexOf('\n');
  const head = headEnd < 0 ? text : text.slice(0, headEnd);
  const count = (c: string): number => head.split(c).length - 1;
  const delim = count('\t') > count(',') && count('\t') >= count(';') ? '\t' : count(';') > count(',') ? ';' : ',';
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === delim) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      if (rows.length > FEED_MAX_FEATURES + 1) throw tooMany(rows.length);
    } else field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

const LAT_NAMES = ['latitude', 'lat', 'y', 'ycoord', 'point_y', 'lat_dd'];
const LON_NAMES = ['longitude', 'lon', 'lng', 'long', 'x', 'xcoord', 'point_x', 'lon_dd'];
const WKT_NAMES = ['wkt', 'geom', 'geometry', 'the_geom', 'shape', 'wkt_geom'];

function findColumn(headers: string[], wanted: string | undefined, names: string[]): number {
  const lower = headers.map((h) => h.trim().toLowerCase());
  if (wanted) return lower.indexOf(wanted.trim().toLowerCase());
  for (const n of names) {
    const at = lower.indexOf(n);
    if (at >= 0) return at;
  }
  return -1;
}

/** Number or null; "1,5" is not a decimal here, a feed is not a locale guess. */
function toNumber(s: string | undefined): number | null {
  if (s === undefined) return null;
  const t = s.trim();
  if (t === '' || !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function parseCsv(text: string, options: FeedOptions = {}): ParsedFeed {
  const rows = parseCsvRows(text);
  if (rows.length === 0) throw new FeedParseError('The CSV is empty.');
  const headers = rows[0]!.map((h) => h.trim());
  if (headers.every((h) => h === '')) throw new FeedParseError('The CSV has no header row.');
  const wkt = findColumn(headers, options.wktField, WKT_NAMES);
  const lat = findColumn(headers, options.latField, LAT_NAMES);
  const lon = findColumn(headers, options.lonField, LON_NAMES);
  if (options.latField && lat < 0) throw new FeedParseError(`The CSV has no column "${options.latField}".`);
  if (options.lonField && lon < 0) throw new FeedParseError(`The CSV has no column "${options.lonField}".`);
  if (options.wktField && wkt < 0) throw new FeedParseError(`The CSV has no column "${options.wktField}".`);
  const hasPoint = lat >= 0 && lon >= 0;
  // Named columns decide. Otherwise coordinate columns win over a WKT column.
  const useWkt = options.wktField
    ? true
    : options.latField || options.lonField
      ? false
      : !hasPoint && wkt >= 0;
  const geometryColumns = new Set<number>();
  if (useWkt) geometryColumns.add(wkt);
  else if (hasPoint) {
    geometryColumns.add(lat);
    geometryColumns.add(lon);
  }
  const columns = headers.filter((h, i) => h !== '' && !geometryColumns.has(i));
  const features: FeedFeature[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    const properties: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      if (h === '' || geometryColumns.has(i)) return;
      const v = cells[i];
      setProp(properties, h, v === undefined || v === '' ? null : v);
    });
    let geometry: GeoJsonGeometry | null = null;
    if (useWkt) geometry = parseWkt(cells[wkt] ?? '');
    else if (hasPoint) {
      const y = toNumber(cells[lat]);
      const x = toNumber(cells[lon]);
      if (x !== null && y !== null) geometry = cleanGeometry({ type: 'Point', coordinates: [x, y] });
    }
    features.push({ properties, geometry });
  }
  return { features, columns };
}

// WKT ----------------------------------------------------------------

/** WKT (2D, optional Z ignored) to GeoJSON. Null for anything it cannot read. */
export function parseWkt(input: string): GeoJsonGeometry | null {
  let s = input.trim();
  if (s === '') return null;
  s = s.replace(/^SRID=\d+;/i, '');
  const m = /^([A-Za-z]+)\s*(?:Z|M|ZM)?\s*(\(.*\)|EMPTY)$/s.exec(s);
  if (!m || m[2] === 'EMPTY') return null;
  const type = m[1]!.toUpperCase();
  const body = m[2]!;
  let pos = 0;
  const parseTree = (): unknown => {
    // body[pos] is '('
    pos++;
    const out: unknown[] = [];
    for (;;) {
      while (body[pos] === ' ') pos++;
      if (body[pos] === '(') out.push(parseTree());
      else {
        let end = pos;
        while (end < body.length && body[end] !== ',' && body[end] !== ')') end++;
        const parts = body.slice(pos, end).trim().split(/\s+/);
        const nums = parts.map(Number);
        if (nums.length < 2 || !nums.every(Number.isFinite)) throw new FeedParseError('bad WKT');
        out.push([nums[0], nums[1]]);
        pos = end;
      }
      while (body[pos] === ' ') pos++;
      if (body[pos] === ',') {
        pos++;
        continue;
      }
      if (body[pos] === ')') {
        pos++;
        return out;
      }
      throw new FeedParseError('bad WKT');
    }
  };
  try {
    const tree = parseTree() as unknown[];
    const coordinates = type === 'POINT' ? tree[0] : tree;
    const names: Record<string, string> = {
      POINT: 'Point',
      LINESTRING: 'LineString',
      POLYGON: 'Polygon',
      MULTIPOINT: 'MultiPoint',
      MULTILINESTRING: 'MultiLineString',
      MULTIPOLYGON: 'MultiPolygon',
    };
    const t = names[type];
    if (!t) return null;
    // MULTIPOINT (1 2, 3 4) and MULTIPOINT ((1 2), (3 4)) both appear.
    const coords =
      type === 'MULTIPOINT' && Array.isArray(coordinates)
        ? (coordinates as unknown[]).map((p) => (Array.isArray(p) && Array.isArray(p[0]) ? p[0] : p))
        : coordinates;
    return cleanGeometry({ type: t, coordinates: coords });
  } catch {
    return null;
  }
}

// XML: KML and GeoRSS --------------------------------------------------

function asArray<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

function text(v: XmlValue | undefined): string | null {
  if (v === undefined) return null;
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return text(v[0]);
  const t = (v as XmlElement)['#text'];
  return typeof t === 'string' ? t.trim() : null;
}

/** Every element among the values, in order. */
function elements(v: XmlValue | undefined): XmlElement[] {
  const out: XmlElement[] = [];
  for (const x of asArray(v)) {
    const e = el(x);
    if (e) out.push(e);
  }
  return out;
}

function el(v: XmlValue | undefined): XmlElement | null {
  if (Array.isArray(v)) return el(v[0]);
  return v !== null && typeof v === 'object' ? (v as XmlElement) : null;
}

/** "lon,lat[,alt] lon,lat ..." as KML writes it. */
function kmlCoords(v: XmlValue | undefined): Position[] {
  const s = text(v);
  if (!s) return [];
  const out: Position[] = [];
  for (const tuple of s.split(/\s+/)) {
    const [x, y] = tuple.split(',').map(Number);
    if (finite(x) && finite(y)) out.push([x, y]);
  }
  return out;
}

function kmlGeometries(node: XmlElement): GeoJsonGeometry[] {
  const out: GeoJsonGeometry[] = [];
  for (const p of asArray(node.Point)) {
    const c = kmlCoords(el(p)?.coordinates);
    if (c[0]) out.push({ type: 'Point', coordinates: c[0] } as GeoJsonGeometry);
  }
  for (const l of asArray(node.LineString)) {
    const c = kmlCoords(el(l)?.coordinates);
    if (c.length >= 2) out.push({ type: 'LineString', coordinates: c } as GeoJsonGeometry);
  }
  for (const p of asArray(node.Polygon)) {
    const poly = el(p);
    if (!poly) continue;
    const outer = kmlCoords(el(el(poly.outerBoundaryIs)?.LinearRing)?.coordinates);
    if (outer.length < 4) continue;
    const rings = [outer];
    for (const inner of asArray(poly.innerBoundaryIs)) {
      const ring = kmlCoords(el(el(inner)?.LinearRing)?.coordinates);
      if (ring.length >= 4) rings.push(ring);
    }
    out.push({ type: 'Polygon', coordinates: rings } as GeoJsonGeometry);
  }
  for (const mg of asArray(node.MultiGeometry)) {
    const m = el(mg);
    if (m) out.push(...kmlGeometries(m));
  }
  return out;
}

function combine(geoms: GeoJsonGeometry[]): GeoJsonGeometry | null {
  if (geoms.length === 0) return null;
  if (geoms.length === 1) return cleanGeometry(geoms[0]);
  const type = (geoms[0] as { type: string }).type;
  if (!geoms.every((g) => (g as { type: string }).type === type)) return cleanGeometry(geoms[0]);
  const multi = { Point: 'MultiPoint', LineString: 'MultiLineString', Polygon: 'MultiPolygon' }[type];
  if (!multi) return cleanGeometry(geoms[0]);
  return cleanGeometry({
    type: multi,
    coordinates: geoms.map((g) => (g as unknown as { coordinates: unknown }).coordinates),
  });
}

function findPlacemarks(node: XmlElement, out: XmlElement[]): void {
  for (const p of asArray(node.Placemark)) {
    const e = el(p);
    if (e) out.push(e);
  }
  for (const key of ['Document', 'Folder']) {
    for (const child of asArray(node[key])) {
      const e = el(child);
      if (e) findPlacemarks(e, out);
    }
  }
}

export function parseKml(xml: string): ParsedFeed {
  let doc: XmlElement;
  try {
    doc = parseXml(xml);
  } catch {
    throw new FeedParseError('The response is not valid KML.');
  }
  const root = el(doc.kml) ?? el(doc.Document) ?? el(doc.Folder);
  if (!root) throw new FeedParseError('The response is not KML.');
  const placemarks: XmlElement[] = [];
  findPlacemarks(root, placemarks);
  if (placemarks.length > FEED_MAX_FEATURES) throw tooMany(placemarks.length);
  const features: FeedFeature[] = [];
  const columns = new Set<string>();
  for (const pm of placemarks) {
    const properties: Record<string, unknown> = {};
    const name = text(pm.name);
    if (name !== null) properties.name = name;
    const description = text(pm.description);
    if (description !== null) properties.description = description;
    const extended = el(pm.ExtendedData);
    if (extended) {
      for (const d of asArray(extended.Data)) {
        const e = el(d);
        const key = e && typeof e['@_name'] === 'string' ? (e['@_name'] as string) : null;
        if (key) setProp(properties, key, text(e?.value) ?? null);
      }
      for (const sd of asArray(el(extended.SchemaData)?.SimpleData)) {
        const e = el(sd);
        const key = e && typeof e['@_name'] === 'string' ? (e['@_name'] as string) : null;
        if (key) setProp(properties, key, text(sd) ?? null);
      }
    }
    collect(columns, properties);
    features.push({ properties, geometry: combine(kmlGeometries(pm)) });
  }
  return { features, columns: [...columns] };
}

/** "lat lon lat lon ..." as GeoRSS writes it. */
function georssPairs(v: XmlValue | undefined): Position[] {
  const s = text(v);
  if (!s) return [];
  const nums = s.split(/[\s,]+/).filter(Boolean).map(Number);
  const out: Position[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const lat = nums[i]!;
    const lon = nums[i + 1]!;
    if (finite(lat) && finite(lon)) out.push([lon, lat]);
  }
  return out;
}

function georssGeometry(item: XmlElement): GeoJsonGeometry | null {
  const point = georssPairs(item.point)[0];
  if (point) return cleanGeometry({ type: 'Point', coordinates: point });
  const line = georssPairs(item.line);
  if (line.length >= 2) return cleanGeometry({ type: 'LineString', coordinates: line });
  const poly = georssPairs(item.polygon);
  if (poly.length >= 4) return cleanGeometry({ type: 'Polygon', coordinates: [poly] });
  // GML flavour: <georss:where><gml:Point><gml:pos>lat lon</gml:pos>
  const where = el(item.where);
  if (where) {
    const gmlPoint = georssPairs(el(where.Point)?.pos)[0];
    if (gmlPoint) return cleanGeometry({ type: 'Point', coordinates: gmlPoint });
  }
  // W3C geo: <geo:lat> and <geo:long>
  const lat = toNumber(text(item.lat) ?? undefined);
  const lon = toNumber(text(item.long) ?? text(item.lon) ?? undefined);
  if (lat !== null && lon !== null) return cleanGeometry({ type: 'Point', coordinates: [lon, lat] });
  return null;
}

export function parseGeoRss(xml: string): ParsedFeed {
  let doc: XmlElement;
  try {
    doc = parseXml(xml);
  } catch {
    throw new FeedParseError('The response is not valid XML.');
  }
  let items: XmlElement[] = [];
  const rss = el(doc.rss);
  const atom = el(doc.feed);
  const rdf = el(doc.RDF);
  if (rss) items = elements(el(rss.channel)?.item);
  else if (atom) items = elements(atom.entry);
  else if (rdf) items = elements(rdf.item);
  else throw new FeedParseError('The response is not an RSS or Atom feed.');
  if (items.length > FEED_MAX_FEATURES) throw tooMany(items.length);
  const features: FeedFeature[] = [];
  const columns = new Set<string>();
  for (const item of items) {
    const properties: Record<string, unknown> = {};
    for (const key of ['title', 'description', 'summary', 'guid', 'id', 'pubDate', 'published', 'updated', 'category']) {
      const v = text(item[key]);
      if (v !== null && v !== '') properties[key] = v;
    }
    const link = item.link;
    const linkText = typeof link === 'string' ? link : text(el(link)?.['@_href']) ?? text(link);
    if (linkText) properties.link = linkText;
    collect(columns, properties);
    features.push({ properties, geometry: georssGeometry(item) });
  }
  return { features, columns: [...columns] };
}

/** Pick the reader for a format. */
export function parseFeed(format: FeedFormat, body: string, options: FeedOptions = {}): ParsedFeed {
  switch (format) {
    case 'geojson':
    case 'arcgis':
      return parseGeoJson(body);
    case 'csv':
      return parseCsv(body, options);
    case 'kml':
      return parseKml(body);
    case 'georss':
      return parseGeoRss(body);
  }
}
