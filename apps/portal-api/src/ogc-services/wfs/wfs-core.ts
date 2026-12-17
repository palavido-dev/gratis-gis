// SPDX-License-Identifier: AGPL-3.0-or-later
import { Logger } from '@nestjs/common';

import type { EsriField, EsriLayerSchema } from '../../featureserver/esri-fields.js';
import { OgcServiceError } from '../ogc-exception.js';
import { OGC_NAME_PREFIX, OGC_NAMESPACE_URI } from '../ogc-names.js';
import { escapeXml, isNcName, parseOgcXml, textOf, type OgcXmlNode } from '../ogc-xml.js';
import type { WmtsLayerInfo } from '../wmts/wmts-core.js';
import { DEFAULT_SRS, parseSrsName, srsUrn, writeGml, type GeoJsonGeom, type SrsName } from './gml.js';
import { parseTransaction, type TransactionRequest } from './wfs-transaction.js';

/**
 * WFS 2.0.0 documents and request parsing. Pure: no database, no HTTP.
 * Reads over GET or POST; Transaction (WFS-T) only as an XML POST, see
 * wfs-transaction.ts.
 */

export const WFS_VERSION = '2.0.0';
/** Most features one GetFeature page returns, whatever COUNT asks. */
export const WFS_MAX_PAGE = 2000;

export type WfsFormat = 'gml' | 'geojson';

export interface WfsBbox {
  /** minx, miny, maxx, maxy in the axis order of `srs`. */
  coords: [number, number, number, number];
  srs: SrsName;
}

export interface GetFeatureRequest {
  typeName: string;
  propertyNames: string[] | null;
  srs: SrsName | null;
  filter: OgcXmlNode | null;
  resourceIds: string[] | null;
  bbox: WfsBbox | null;
  startIndex: number;
  count: number | null;
  hits: boolean;
  format: WfsFormat;
}

export type WfsRequest =
  | { op: 'GetCapabilities' }
  | { op: 'DescribeFeatureType'; typeNames: string[] | null }
  | ({ op: 'GetFeature' } & GetFeatureRequest)
  | TransactionRequest;

const fail = (code: ConstructorParameters<typeof OgcServiceError>[0], msg: string, loc?: string) => new OgcServiceError(code, msg, loc);

function checkVersion(v: string | undefined): void {
  if (v === undefined || v === '') return;
  if (v !== '2.0.0' && v !== '2.0') throw fail('InvalidParameterValue', 'Only WFS version 2.0.0 is supported', 'version');
}

/** Output formats a client may name. GML 3.2 is the default. */
export function readFormat(raw: string | undefined | null): WfsFormat {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return 'gml';
  if (v === 'application/json' || v === 'application/geo+json' || v === 'geojson' || v === 'json') return 'geojson';
  if (v.startsWith('text/xml') || v.startsWith('application/gml+xml') || v === 'gml3' || v === 'gml32') return 'gml';
  throw fail('InvalidParameterValue', `Output format ${raw} is not supported`, 'outputFormat');
}

function intParam(raw: string | undefined, name: string): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  if (!/^[0-9]{1,9}$/.test(raw.trim())) throw fail('InvalidParameterValue', `${name} must be a whole number`, name);
  return Number(raw.trim());
}

function splitNames(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function readBbox(raw: string | undefined): WfsBbox | null {
  if (raw === undefined || raw.trim() === '') return null;
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length !== 4 && parts.length !== 5) throw fail('InvalidParameterValue', 'BBOX is minx,miny,maxx,maxy[,crs]', 'bbox');
  const nums = parts.slice(0, 4).map((s) => (s === '' ? NaN : Number(s)));
  if (nums.some((n) => !Number.isFinite(n))) throw fail('InvalidParameterValue', 'BBOX needs four numbers', 'bbox');
  const srs = parts.length === 5 ? srsOrThrow(parts[4]!, 'bbox') : DEFAULT_SRS;
  return { coords: nums as [number, number, number, number], srs };
}

function srsOrThrow(raw: string, locator: string): SrsName {
  try {
    return parseSrsName(raw);
  } catch {
    throw fail('InvalidParameterValue', `The coordinate system ${raw} is not recognised`, locator);
  }
}

function lowerKeys(query: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(query)) {
    const first = Array.isArray(v) ? v[0] : v;
    if (typeof first === 'string' && !out.has(k.toLowerCase())) out.set(k.toLowerCase(), first);
  }
  return out;
}

function parseFilterText(text: string): OgcXmlNode {
  try {
    const node = parseOgcXml(text);
    if (node.local !== 'Filter') throw fail('InvalidParameterValue', 'FILTER must be a Filter element', 'filter');
    return node;
  } catch (e) {
    if (e instanceof OgcServiceError) throw e;
    throw fail('OperationParsingFailed', `The filter is not valid XML: ${(e as Error).message}`, 'filter');
  }
}

/** Read and validate a KVP request. Throws OgcServiceError with the right WFS code. */
export function parseKvp(query: Record<string, unknown>): WfsRequest {
  const q = lowerKeys(query);
  const service = q.get('service');
  if (service === undefined) throw fail('MissingParameterValue', 'SERVICE is required', 'service');
  if (service.toUpperCase() !== 'WFS') throw fail('InvalidParameterValue', 'SERVICE must be WFS', 'service');
  const request = q.get('request');
  if (request === undefined) throw fail('MissingParameterValue', 'REQUEST is required', 'request');
  const op = request.toLowerCase();
  const accept = q.get('acceptversions');
  if (accept !== undefined && !splitNames(accept).some((v) => v === '2.0.0' || v === '2.0')) {
    throw fail('VersionNegotiationFailed', 'This server speaks WFS 2.0.0', 'acceptVersions');
  }
  if (op === 'getcapabilities') return { op: 'GetCapabilities' };
  checkVersion(q.get('version'));
  if (op === 'describefeaturetype') {
    const names = splitNames(q.get('typenames') ?? q.get('typename'));
    return { op: 'DescribeFeatureType', typeNames: names.length > 0 ? names : null };
  }
  if (op === 'transaction') throw fail('OperationNotSupported', 'A Transaction is sent as an XML POST, not in a query string', 'request');
  if (op !== 'getfeature') throw fail('OperationNotSupported', `${request} is not supported`, 'request');

  const hasStored = q.has('storedquery_id');
  if (hasStored) throw fail('OptionNotSupported', 'Stored queries are not supported', 'STOREDQUERY_ID');
  if (q.has('sortby')) throw fail('OptionNotSupported', 'SORTBY is not supported', 'sortBy');
  if (q.has('join') || q.has('aliases')) throw fail('OptionNotSupported', 'Joins are not supported', 'typeNames');
  const names = splitNames(q.get('typenames') ?? q.get('typename'));
  const rids = splitNames(q.get('resourceid') ?? q.get('featureid'));
  if (names.length === 0) {
    if (rids.length === 0) throw fail('MissingParameterValue', 'TYPENAMES is required', 'typeNames');
    // A bare RESOURCEID names its own type: `<type>.<oid>`.
    const dot = rids[0]!.lastIndexOf('.');
    if (dot < 0) throw fail('InvalidParameterValue', 'A RESOURCEID looks like <type>.<id>', 'resourceId');
    names.push(rids[0]!.slice(0, dot));
  }
  if (names.length !== 1) throw fail('OptionNotSupported', 'Ask for one feature type at a time', 'typeNames');
  const filterText = q.get('filter');
  const bbox = readBbox(q.get('bbox'));
  if ((filterText !== undefined && filterText.trim() !== '') && (bbox !== null || rids.length > 0)) {
    throw fail('InvalidParameterValue', 'FILTER cannot be combined with BBOX or RESOURCEID', 'filter');
  }
  const props = splitNames(q.get('propertyname'));
  const srsRaw = q.get('srsname');
  const result = (q.get('resulttype') ?? 'results').toLowerCase();
  if (result !== 'results' && result !== 'hits') throw fail('InvalidParameterValue', 'RESULTTYPE is results or hits', 'resultType');
  return {
    op: 'GetFeature',
    typeName: names[0]!,
    propertyNames: props.length > 0 && props[0] !== '*' ? props : null,
    srs: srsRaw === undefined || srsRaw.trim() === '' ? null : srsOrThrow(srsRaw, 'srsName'),
    filter: filterText !== undefined && filterText.trim() !== '' ? parseFilterText(filterText) : null,
    resourceIds: rids.length > 0 ? rids : null,
    bbox,
    startIndex: intParam(q.get('startindex'), 'startIndex') ?? 0,
    count: intParam(q.get('count') ?? q.get('maxfeatures'), 'count'),
    hits: result === 'hits',
    format: readFormat(q.get('outputformat')),
  };
}

/** Read an XML POST body. */
export function parseXmlRequest(body: unknown): WfsRequest {
  if (typeof body !== 'string' || body.trim() === '') {
    throw fail('MissingParameterValue', 'The request body is empty. Send an XML request or use a query string', 'request');
  }
  let root: OgcXmlNode;
  try {
    root = parseOgcXml(body);
  } catch (e) {
    throw fail('OperationParsingFailed', `The request is not valid XML: ${(e as Error).message}`);
  }
  const service = root.attrs['service'];
  if (service !== undefined && service.toUpperCase() !== 'WFS') throw fail('InvalidParameterValue', 'service must be WFS', 'service');
  // A Transaction checks its own version: QGIS sends WFS 1.1.0 transactions.
  if (root.local !== 'Transaction') checkVersion(root.attrs['version']);
  switch (root.local) {
    case 'GetCapabilities': {
      const versions = root.children.find((c) => c.local === 'AcceptVersions');
      if (versions && !versions.children.some((v) => textOf(v).trim() === '2.0.0' || textOf(v).trim() === '2.0')) {
        throw fail('VersionNegotiationFailed', 'This server speaks WFS 2.0.0', 'acceptVersions');
      }
      return { op: 'GetCapabilities' };
    }
    case 'DescribeFeatureType': {
      const names = root.children.filter((c) => c.local === 'TypeName').map((c) => textOf(c).trim()).filter((s) => s !== '');
      return { op: 'DescribeFeatureType', typeNames: names.length > 0 ? names : null };
    }
    case 'GetFeature': {
      const queries = root.children.filter((c) => c.local === 'Query');
      if (queries.length !== 1) throw fail('OptionNotSupported', 'Send exactly one Query', 'Query');
      const query = queries[0]!;
      const typeNames = splitNames((query.attrs['typeNames'] ?? query.attrs['typeName'] ?? '').replace(/\s+/g, ','));
      if (typeNames.length !== 1) throw fail(typeNames.length === 0 ? 'MissingParameterValue' : 'OptionNotSupported', 'Name exactly one feature type in Query typeNames', 'typeNames');
      if (query.children.some((c) => c.local === 'SortBy')) throw fail('OptionNotSupported', 'SortBy is not supported', 'sortBy');
      if (root.attrs['storedquery_id'] !== undefined) throw fail('OptionNotSupported', 'Stored queries are not supported');
      const filter = query.children.find((c) => c.local === 'Filter') ?? null;
      const props = query.children.filter((c) => c.local === 'PropertyName').map((c) => textOf(c).trim()).filter((s) => s !== '');
      const result = (root.attrs['resultType'] ?? 'results').toLowerCase();
      if (result !== 'results' && result !== 'hits') throw fail('InvalidParameterValue', 'resultType is results or hits', 'resultType');
      const srsRaw = query.attrs['srsName'];
      return {
        op: 'GetFeature',
        typeName: typeNames[0]!,
        propertyNames: props.length > 0 ? props : null,
        srs: srsRaw === undefined || srsRaw.trim() === '' ? null : srsOrThrow(srsRaw, 'srsName'),
        filter,
        resourceIds: null,
        bbox: null,
        startIndex: intParam(root.attrs['startIndex'], 'startIndex') ?? 0,
        count: intParam(root.attrs['count'], 'count'),
        hits: result === 'hits',
        format: readFormat(root.attrs['outputFormat']),
      };
    }
    case 'Transaction':
      return parseTransaction(root);
    default:
      throw fail('OperationNotSupported', `${root.local} is not supported`, 'request');
  }
}

/** The local part of a layer's public name, `L<itemId>__<layerKey>`. */
export function localOf(publicName: string): string {
  return publicName.startsWith(`${OGC_NAME_PREFIX}:`) ? publicName.slice(OGC_NAME_PREFIX.length + 1) : publicName;
}

const NS_DECLS =
  `xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:ows="http://www.opengis.net/ows/1.1" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
  `xmlns:fes="http://www.opengis.net/fes/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
  `xmlns:${OGC_NAME_PREFIX}="${OGC_NAMESPACE_URI}"`;

export interface WfsCapabilitiesInput {
  /** Absolute URL of the endpoint, no query string. */
  endpoint: string;
  title: string;
  layers: WmtsLayerInfo[];
  /** Offer Transaction: only where the caller can sign in with a key. */
  transactional?: boolean;
}

export function buildCapabilities(input: WfsCapabilitiesInput): string {
  const ep = escapeXml(input.endpoint);
  const op = (name: string, params: string): string =>
    `<ows:Operation name="${name}"><ows:DCP><ows:HTTP><ows:Get xlink:href="${ep}"/></ows:HTTP></ows:DCP>${params}</ows:Operation>`;
  const post = (name: string, params: string): string =>
    `<ows:Operation name="${name}"><ows:DCP><ows:HTTP><ows:Post xlink:href="${ep}"/></ows:HTTP></ows:DCP>${params}</ows:Operation>`;
  const formats = (name: string, values: string[]): string =>
    `<ows:Parameter name="${name}"><ows:AllowedValues>${values.map((v) => `<ows:Value>${escapeXml(v)}</ows:Value>`).join('')}</ows:AllowedValues></ows:Parameter>`;
  const constraint = (name: string, value: string): string =>
    `<ows:Constraint name="${name}"><ows:NoValues/><ows:DefaultValue>${value}</ows:DefaultValue></ows:Constraint>`;
  const types = input.layers
    .map((l) => {
      const [w, s, e, n] = l.bbox ?? [-180, -90, 180, 90];
      return (
        `<FeatureType><Name>${escapeXml(l.name)}</Name><Title>${escapeXml(l.title)}</Title>` +
        (l.description !== '' ? `<Abstract>${escapeXml(l.description)}</Abstract>` : '') +
        `<DefaultCRS>${srsUrn(4326)}</DefaultCRS><OtherCRS>${srsUrn(3857)}</OtherCRS>` +
        `<OutputFormats><Format>application/gml+xml; version=3.2</Format><Format>application/json</Format></OutputFormats>` +
        `<ows:WGS84BoundingBox><ows:LowerCorner>${w} ${s}</ows:LowerCorner><ows:UpperCorner>${e} ${n}</ows:UpperCorner></ows:WGS84BoundingBox></FeatureType>`
      );
    })
    .join('');
  const comparison = ['PropertyIsEqualTo', 'PropertyIsNotEqualTo', 'PropertyIsLessThan', 'PropertyIsGreaterThan', 'PropertyIsLessThanOrEqualTo', 'PropertyIsGreaterThanOrEqualTo', 'PropertyIsLike', 'PropertyIsNull', 'PropertyIsBetween'];
  const spatial = ['BBOX', 'Intersects', 'Within', 'Contains', 'Crosses', 'Overlaps', 'Touches'];
  const cap = (name: string, yes: boolean): string => `<fes:Constraint name="${name}"><ows:NoValues/><ows:DefaultValue>${yes ? 'TRUE' : 'FALSE'}</ows:DefaultValue></fes:Constraint>`;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<wfs:WFS_Capabilities version="${WFS_VERSION}" ${NS_DECLS}>` +
    `<ows:ServiceIdentification><ows:Title>${escapeXml(input.title)}</ows:Title><ows:ServiceType>WFS</ows:ServiceType><ows:ServiceTypeVersion>${WFS_VERSION}</ows:ServiceTypeVersion></ows:ServiceIdentification>` +
    `<ows:OperationsMetadata>` +
    op('GetCapabilities', formats('AcceptVersions', ['2.0.0']) + formats('AcceptFormats', ['text/xml'])) +
    op('DescribeFeatureType', formats('outputFormat', ['application/gml+xml; version=3.2'])) +
    op('GetFeature', formats('outputFormat', ['application/gml+xml; version=3.2', 'application/json'])) +
    (input.transactional ? post('Transaction', formats('inputFormat', ['application/gml+xml; version=3.2']) + formats('releaseAction', ['ALL'])) : '') +
    constraint('ImplementsBasicWFS', 'FALSE') +
    constraint('ImplementsTransactionalWFS', input.transactional ? 'TRUE' : 'FALSE') +
    constraint('KVPEncoding', 'TRUE') +
    constraint('XMLEncoding', input.transactional ? 'TRUE' : 'FALSE') +
    constraint('SOAPEncoding', 'FALSE') +
    constraint('ImplementsResultPaging', 'TRUE') +
    constraint('ImplementsStandardJoins', 'FALSE') +
    constraint('ImplementsSpatialJoins', 'FALSE') +
    constraint('ImplementsTemporalJoins', 'FALSE') +
    constraint('ImplementsFeatureVersioning', 'FALSE') +
    constraint('ManageStoredQueries', 'FALSE') +
    `<ows:Constraint name="CountDefault"><ows:NoValues/><ows:DefaultValue>${WFS_MAX_PAGE}</ows:DefaultValue></ows:Constraint>` +
    `</ows:OperationsMetadata>` +
    `<FeatureTypeList>${types}</FeatureTypeList>` +
    `<fes:Filter_Capabilities><fes:Conformance>` +
    cap('ImplementsQuery', true) +
    cap('ImplementsAdHocQuery', true) +
    cap('ImplementsFunctions', false) +
    cap('ImplementsMinStandardFilter', true) +
    cap('ImplementsStandardFilter', true) +
    cap('ImplementsMinSpatialFilter', true) +
    cap('ImplementsSpatialFilter', true) +
    cap('ImplementsMinTemporalFilter', false) +
    cap('ImplementsResourceId', true) +
    cap('ImplementsSorting', false) +
    `</fes:Conformance>` +
    `<fes:Id_Capabilities><fes:ResourceIdentifier name="fes:ResourceId"/></fes:Id_Capabilities>` +
    `<fes:Scalar_Capabilities><fes:LogicalOperators/><fes:ComparisonOperators>${comparison.map((c) => `<fes:ComparisonOperator name="${c}"/>`).join('')}</fes:ComparisonOperators></fes:Scalar_Capabilities>` +
    `<fes:Spatial_Capabilities><fes:GeometryOperands>${['gml:Point', 'gml:LineString', 'gml:Polygon', 'gml:Envelope'].map((g) => `<fes:GeometryOperand name="${g}"/>`).join('')}</fes:GeometryOperands><fes:SpatialOperators>${spatial.map((s) => `<fes:SpatialOperator name="${s}"/>`).join('')}</fes:SpatialOperators></fes:Spatial_Capabilities>` +
    `</fes:Filter_Capabilities></wfs:WFS_Capabilities>\n`
  );
}

/** The property name that carries the geometry, unless a field already uses it. */
export function geometryProperty(schema: EsriLayerSchema): string {
  const taken = new Set(schema.fields.map((f) => f.name.toLowerCase()));
  return taken.has('geometry') ? 'gg_geometry' : 'geometry';
}

/** Fields written as properties: every layer field whose name is a valid XML name. */
export function wfsFields(schema: EsriLayerSchema): EsriField[] {
  return schema.fields.filter((f) => isNcName(f.name));
}

const XSD_TYPE: Record<EsriField['kind'], string> = {
  oid: 'xs:long',
  globalid: 'xs:string',
  string: 'xs:string',
  integer: 'xs:long',
  double: 'xs:double',
  date: 'xs:dateTime',
  boolean: 'xs:boolean',
  multi: 'xs:string',
};

const GML_PROPERTY: Record<string, string> = {
  esriGeometryPoint: 'gml:PointPropertyType',
  esriGeometryPolyline: 'gml:MultiCurvePropertyType',
  esriGeometryPolygon: 'gml:MultiSurfacePropertyType',
};

export interface DescribedType {
  /** `L<itemId>__<layerKey>` */
  local: string;
  schema: EsriLayerSchema;
  geometryType: string | null;
}

/** The XML Schema for one or more feature types. */
export function buildDescribe(types: DescribedType[]): string {
  const blocks = types
    .map((t) => {
      const props = wfsFields(t.schema)
        .map((f) => `<xs:element name="${escapeXml(f.name)}" type="${XSD_TYPE[f.kind]}" minOccurs="0" nillable="true"/>`)
        .join('');
      const gmlType = t.geometryType ? (GML_PROPERTY[t.geometryType] ?? 'gml:GeometryPropertyType') : null;
      const geom = gmlType ? `<xs:element name="${geometryProperty(t.schema)}" type="${gmlType}" minOccurs="0" nillable="true"/>` : '';
      return (
        `<xs:complexType name="${escapeXml(t.local)}Type"><xs:complexContent><xs:extension base="gml:AbstractFeatureType"><xs:sequence>${geom}${props}</xs:sequence></xs:extension></xs:complexContent></xs:complexType>` +
        `<xs:element name="${escapeXml(t.local)}" type="${OGC_NAME_PREFIX}:${escapeXml(t.local)}Type" substitutionGroup="gml:AbstractFeature"/>`
      );
    })
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:gml="http://www.opengis.net/gml/3.2" ` +
    `xmlns:${OGC_NAME_PREFIX}="${OGC_NAMESPACE_URI}" targetNamespace="${OGC_NAMESPACE_URI}" elementFormDefault="qualified">` +
    `<xs:import namespace="http://www.opengis.net/gml/3.2" schemaLocation="http://schemas.opengis.net/gml/3.2.1/gml.xsd"/>${blocks}</xs:schema>\n`
  );
}

/** A line or polygon layer declares Multi geometry, so single geometries are promoted to match. */
export function promoteGeometry(g: GeoJsonGeom | null, geometryType: string | null): GeoJsonGeom | null {
  if (!g) return null;
  if (geometryType === 'esriGeometryPolyline' && g.type === 'LineString') return { type: 'MultiLineString', coordinates: [g.coordinates] };
  if (geometryType === 'esriGeometryPolygon' && g.type === 'Polygon') return { type: 'MultiPolygon', coordinates: [g.coordinates] };
  return g;
}

const log = new Logger('WfsOutput');

/** GML for a geometry, or null when it has none or is a kind GML output cannot carry (one odd row must not fail the page). */
function gmlOrNull(g: GeoJsonGeom | null, srs: SrsName, id: string): string | null {
  if (!g) return null;
  try {
    return writeGml(g, srs, id);
  } catch {
    log.warn(`Feature ${id} has a ${g.type} geometry that GML output cannot carry; wrote it empty`);
    return null;
  }
}

export interface OutRow {
  oid: number;
  attributes: Record<string, string | number | null>;
  geojson: GeoJsonGeom | null;
}

function gmlValue(f: EsriField, v: string | number | null): string | null {
  if (v === null) return null;
  if (f.kind === 'date') return typeof v === 'number' ? new Date(v).toISOString() : String(v);
  if (f.kind === 'boolean') return v === 1 || v === '1' ? 'true' : 'false';
  return String(v);
}

export interface FeatureCollectionInput {
  local: string;
  schema: EsriLayerSchema;
  geometryType: string | null;
  rows: OutRow[];
  fields: EsriField[];
  srs: SrsName;
  /** The count, or null when it was not counted (later pages) and goes out as `unknown`. */
  numberMatched: number | null;
  /** URL of the next page, or null on the last page. */
  next: string | null;
  timestamp: string;
}

/** A GML 3.2 FeatureCollection. */
export function buildFeatureCollection(i: FeatureCollectionInput): string {
  const tag = `${OGC_NAME_PREFIX}:${i.local}`;
  const geomName = geometryProperty(i.schema);
  const members = i.rows
    .map((r) => {
      const id = `${i.local}.${r.oid}`;
      const props = i.fields
        .map((f) => {
          const v = gmlValue(f, r.attributes[f.name] ?? null);
          return v === null ? `<${OGC_NAME_PREFIX}:${f.name} xsi:nil="true"/>` : `<${OGC_NAME_PREFIX}:${f.name}>${escapeXml(v)}</${OGC_NAME_PREFIX}:${f.name}>`;
        })
        .join('');
      const g = promoteGeometry(r.geojson, i.geometryType);
      const written = i.geometryType ? gmlOrNull(g, i.srs, `${id}.geom`) : null;
      const geom = i.geometryType
        ? written !== null
          ? `<${OGC_NAME_PREFIX}:${geomName}>${written}</${OGC_NAME_PREFIX}:${geomName}>`
          : `<${OGC_NAME_PREFIX}:${geomName} xsi:nil="true"/>`
        : '';
      return `<wfs:member><${tag} gml:id="${escapeXml(id)}">${geom}${props}</${tag}></wfs:member>`;
    })
    .join('');
  const next = i.next !== null ? ` next="${escapeXml(i.next)}"` : '';
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<wfs:FeatureCollection ${NS_DECLS} timeStamp="${i.timestamp}" numberMatched="${i.numberMatched ?? 'unknown'}" numberReturned="${i.rows.length}"${next}>` +
    members +
    `</wfs:FeatureCollection>\n`
  );
}

/** The `hits` answer: counts, no members. */
export function buildHits(numberMatched: number, timestamp: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<wfs:FeatureCollection ${NS_DECLS} timeStamp="${timestamp}" numberMatched="${numberMatched}" numberReturned="0"/>\n`;
}

/** The GeoJSON answer. Coordinates are x,y (longitude, latitude for 4326). */
export function buildGeoJson(i: FeatureCollectionInput): string {
  const features = i.rows.map((r) => {
    const properties: Record<string, unknown> = {};
    for (const f of i.fields) {
      const v = gmlValue(f, r.attributes[f.name] ?? null);
      properties[f.name] = v === null ? null : f.kind === 'boolean' ? v === 'true' : f.kind === 'integer' || f.kind === 'double' || f.kind === 'oid' ? Number(v) : v;
    }
    return { type: 'Feature', id: `${i.local}.${r.oid}`, geometry: r.geojson, properties };
  });
  return JSON.stringify({
    type: 'FeatureCollection',
    features,
    ...(i.numberMatched !== null ? { numberMatched: i.numberMatched } : {}),
    numberReturned: i.rows.length,
    timeStamp: i.timestamp,
    ...(i.next !== null ? { links: [{ rel: 'next', href: i.next }] } : {}),
    ...(i.srs.epsg !== 4326 ? { crs: { type: 'name', properties: { name: srsUrn(i.srs.epsg) } } } : {}),
  });
}
