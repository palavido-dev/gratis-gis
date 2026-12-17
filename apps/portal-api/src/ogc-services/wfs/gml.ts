// SPDX-License-Identifier: AGPL-3.0-or-later
import { OgcServiceError } from '../ogc-exception.js';
import { escapeXml, textOf, type OgcXmlNode } from '../ogc-xml.js';

/**
 * GML geometry in and out, in Node. Request GML is never given to PostGIS
 * (ST_GeomFromGML runs libxml2 inside the database), so it is read from
 * the parsed tree here and handed on as GeoJSON.
 */

export const GML_NS = 'http://www.opengis.net/gml/3.2';
const GML_NAMESPACES = new Set([GML_NS, 'http://www.opengis.net/gml']);
export const MAX_GML_VERTICES = 50_000;

/** Geographic CRSs whose URN form is latitude first. */
const LAT_LON_EPSG = new Set([4326, 4269, 4258]);

export interface SrsName {
  epsg: number;
  /** True when coordinates are written latitude first, as the URN and URL forms of a geographic CRS do. */
  latFirst: boolean;
}

/** The default CRS of every layer: EPSG:4326 as a URN, so latitude first. */
export const DEFAULT_SRS: SrsName = { epsg: 4326, latFirst: true };

/**
 * `urn:ogc:def:crs:EPSG::4326` and `http://www.opengis.net/def/crs/EPSG/0/4326`
 * keep the authority's axis order (latitude first for 4326). `EPSG:4326` is the
 * short form and means longitude first, as GeoServer treats it.
 */
export function parseSrsName(name: string | undefined | null): SrsName {
  if (name === undefined || name === null || name.trim() === '') return DEFAULT_SRS;
  const s = name.trim();
  let m = /^urn:(?:ogc|x-ogc):def:crs:EPSG:[^:]*:([0-9]{1,6})$/i.exec(s);
  if (m) return { epsg: Number(m[1]), latFirst: LAT_LON_EPSG.has(Number(m[1])) };
  m = /^https?:\/\/www\.opengis\.net\/def\/crs\/EPSG\/[0-9.]+\/([0-9]{1,6})$/i.exec(s);
  if (m) return { epsg: Number(m[1]), latFirst: LAT_LON_EPSG.has(Number(m[1])) };
  m = /^EPSG:([0-9]{1,6})$/i.exec(s);
  if (m) return { epsg: Number(m[1]), latFirst: false };
  if (/^(urn:ogc:def:crs:OGC:1\.3:CRS84|CRS:84|http:\/\/www\.opengis\.net\/def\/crs\/OGC\/1\.3\/CRS84)$/i.test(s)) return { epsg: 4326, latFirst: false };
  throw new OgcServiceError('InvalidParameterValue', `Unsupported coordinate system ${s.slice(0, 60)}`, 'srsName');
}

export function srsUrn(epsg: number): string {
  return `urn:ogc:def:crs:EPSG::${epsg}`;
}

export type GeoJsonGeom = { type: string; coordinates?: unknown; geometries?: unknown };

export interface ParsedGml {
  geojson: GeoJsonGeom;
  srs: SrsName;
  envelope: boolean;
}

const bad = (m: string) => new OgcServiceError('InvalidParameterValue', m, 'Filter');

/** Read a gml geometry element. Throws OgcServiceError on anything unsupported or malformed. */
export function readGml(node: OgcXmlNode, inherited: SrsName = DEFAULT_SRS, counter: { n: number } = { n: 0 }): ParsedGml {
  const srs = node.attrs['srsName'] !== undefined ? parseSrsName(node.attrs['srsName']) : inherited;
  const swap = srs.latFirst;
  const numbers = (text: string, dim: number, noSwap = false): number[][] => {
    const v = text.trim().split(/\s+/).filter((t) => t !== '').map(Number);
    if (v.some((n) => !Number.isFinite(n))) throw bad('A coordinate is not a number');
    if (v.length % dim !== 0 || v.length === 0) throw bad('A coordinate list has the wrong length');
    counter.n += v.length / dim;
    if (counter.n > MAX_GML_VERTICES) throw bad(`The geometry has more than ${MAX_GML_VERTICES} vertices`);
    const out: number[][] = [];
    for (let i = 0; i < v.length; i += dim) {
      const c = v.slice(i, i + dim);
      out.push(swap && !noSwap ? [c[1]!, c[0]!, ...c.slice(2)] : c);
    }
    return out;
  };
  const dimOf = (n: OgcXmlNode): number => {
    const d = n.attrs['srsDimension'];
    return d === '3' ? 3 : 2;
  };
  const gml = (n: OgcXmlNode, local: string): OgcXmlNode[] => n.children.filter((c) => c.local === local && c.ns !== null && GML_NAMESPACES.has(c.ns));
  const coordsOf = (n: OgcXmlNode, dim: number): number[][] => {
    const posList = gml(n, 'posList')[0];
    if (posList) return numbers(textOf(posList), Number(posList.attrs['srsDimension'] ?? dim) === 3 ? 3 : 2);
    const pos = gml(n, 'pos');
    if (pos.length > 0) return pos.flatMap((p) => numbers(textOf(p), dim));
    const coordinates = gml(n, 'coordinates')[0];
    if (coordinates) {
      const pairs = textOf(coordinates).split(/\s+/).filter((t) => t !== '');
      // gml:coordinates is the GML 2 form, always x then y whatever the srsName says. QGIS 3.44 sends it lon first under a urn:...:4326 name.
      return pairs.flatMap((p) => numbers(p.replace(/,/g, ' '), dim, true));
    }
    throw bad('A line or ring has no coordinates');
  };
  const ring = (n: OgcXmlNode, dim: number): number[][] => {
    const lr = gml(n, 'LinearRing')[0];
    if (!lr) throw bad('A polygon ring is missing its LinearRing');
    const c = coordsOf(lr, lr.attrs['srsDimension'] === '3' ? 3 : dim);
    if (c.length < 4) throw bad('A polygon ring needs at least four points');
    return c;
  };
  const polygon = (n: OgcXmlNode): number[][][] => {
    const dim = dimOf(n);
    const outer = gml(n, 'exterior')[0] ?? gml(n, 'outerBoundaryIs')[0];
    if (!outer) throw bad('A polygon has no exterior ring');
    const inner = [...gml(n, 'interior'), ...gml(n, 'innerBoundaryIs')];
    return [ring(outer, dim), ...inner.map((i) => ring(i, dim))];
  };
  const members = (n: OgcXmlNode, ...names: string[]): OgcXmlNode[] => {
    const out: OgcXmlNode[] = [];
    for (const nm of names) {
      for (const m of gml(n, nm)) out.push(...m.children);
      for (const m of gml(n, nm.replace(/Member$/, 'Members'))) out.push(...m.children);
    }
    return out;
  };

  if (node.ns === null || !GML_NAMESPACES.has(node.ns)) throw bad('Expected a GML geometry');
  const dim = dimOf(node);
  switch (node.local) {
    case 'Point':
      return { geojson: { type: 'Point', coordinates: coordsOf(node, dim)[0] }, srs, envelope: false };
    case 'LineString':
    case 'Curve': {
      const seg = node.local === 'Curve' ? gml(node, 'segments')[0]?.children[0] ?? node : node;
      return { geojson: { type: 'LineString', coordinates: coordsOf(seg, dim) }, srs, envelope: false };
    }
    case 'Polygon':
      return { geojson: { type: 'Polygon', coordinates: polygon(node) }, srs, envelope: false };
    case 'Envelope':
    case 'Box': {
      let lo: number[];
      let hi: number[];
      const lc = gml(node, 'lowerCorner')[0];
      const uc = gml(node, 'upperCorner')[0];
      if (lc && uc) {
        lo = numbers(textOf(lc), 2)[0]!;
        hi = numbers(textOf(uc), 2)[0]!;
      } else {
        const c = coordsOf(node, 2);
        if (c.length !== 2) throw bad('An envelope needs two corners');
        lo = c[0]!;
        hi = c[1]!;
      }
      const [x1, y1, x2, y2] = [Math.min(lo[0]!, hi[0]!), Math.min(lo[1]!, hi[1]!), Math.max(lo[0]!, hi[0]!), Math.max(lo[1]!, hi[1]!)];
      return { geojson: { type: 'Polygon', coordinates: [[[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]]] }, srs, envelope: true };
    }
    case 'MultiPoint':
      return { geojson: { type: 'MultiPoint', coordinates: members(node, 'pointMember').map((m) => readGml(m, srs, counter).geojson.coordinates) }, srs, envelope: false };
    case 'MultiLineString':
    case 'MultiCurve':
      return { geojson: { type: 'MultiLineString', coordinates: members(node, 'lineStringMember', 'curveMember').map((m) => readGml(m, srs, counter).geojson.coordinates) }, srs, envelope: false };
    case 'MultiPolygon':
    case 'MultiSurface':
      return { geojson: { type: 'MultiPolygon', coordinates: members(node, 'polygonMember', 'surfaceMember').map((m) => readGml(m, srs, counter).geojson.coordinates) }, srs, envelope: false };
    default:
      throw bad(`GML ${node.local} is not supported`);
  }
}

// ---- output ----------------------------------------------------------

function fmt(n: number): string {
  return String(Number(n.toFixed(9)));
}

function pos(c: number[], swap: boolean): string {
  return swap ? `${fmt(c[1]!)} ${fmt(c[0]!)}` : `${fmt(c[0]!)} ${fmt(c[1]!)}`;
}

function posList(cs: number[][], swap: boolean): string {
  return cs.map((c) => pos(c, swap)).join(' ');
}

/** A GML 3.2 geometry element for a GeoJSON geometry. `id` is the gml:id of the outer element. */
export function writeGml(g: GeoJsonGeom, srs: SrsName, id: string): string {
  const swap = srs.latFirst;
  const attrs = (i: string, top: boolean) => ` gml:id="${escapeXml(i)}"${top ? ` srsName="${srsUrn(srs.epsg)}"` : ''}`;
  const poly = (coords: number[][][], i: string, top: boolean): string => {
    const [outer, ...inner] = coords;
    return (
      `<gml:Polygon${attrs(i, top)}><gml:exterior><gml:LinearRing><gml:posList>${posList(outer!, swap)}</gml:posList></gml:LinearRing></gml:exterior>` +
      inner.map((r) => `<gml:interior><gml:LinearRing><gml:posList>${posList(r, swap)}</gml:posList></gml:LinearRing></gml:interior>`).join('') +
      `</gml:Polygon>`
    );
  };
  switch (g.type) {
    case 'Point':
      return `<gml:Point${attrs(id, true)}><gml:pos>${pos(g.coordinates as number[], swap)}</gml:pos></gml:Point>`;
    case 'LineString':
      return `<gml:LineString${attrs(id, true)}><gml:posList>${posList(g.coordinates as number[][], swap)}</gml:posList></gml:LineString>`;
    case 'Polygon':
      return poly(g.coordinates as number[][][], id, true);
    case 'MultiPoint':
      return `<gml:MultiPoint${attrs(id, true)}>${(g.coordinates as number[][]).map((c, i) => `<gml:pointMember><gml:Point gml:id="${escapeXml(id)}.${i + 1}"><gml:pos>${pos(c, swap)}</gml:pos></gml:Point></gml:pointMember>`).join('')}</gml:MultiPoint>`;
    case 'MultiLineString':
      return `<gml:MultiCurve${attrs(id, true)}>${(g.coordinates as number[][][]).map((c, i) => `<gml:curveMember><gml:LineString gml:id="${escapeXml(id)}.${i + 1}"><gml:posList>${posList(c, swap)}</gml:posList></gml:LineString></gml:curveMember>`).join('')}</gml:MultiCurve>`;
    case 'MultiPolygon':
      return `<gml:MultiSurface${attrs(id, true)}>${(g.coordinates as number[][][][]).map((c, i) => `<gml:surfaceMember>${poly(c, `${id}.${i + 1}`, false)}</gml:surfaceMember>`).join('')}</gml:MultiSurface>`;
    default:
      throw new OgcServiceError('NoApplicableCode', `Cannot write ${g.type} as GML`);
  }
}
