// SPDX-License-Identifier: AGPL-3.0-or-later
import { OgcServiceError } from '../ogc-exception.js';
import { escapeXml } from '../ogc-xml.js';

/**
 * WMTS 1.0.0 documents and request parsing. Pure: no database, no HTTP.
 *
 * One tile matrix set is published, WebMercatorQuad (EPSG:3857, 256 px),
 * because the tiles come from the vector tile pipeline, which is Web
 * Mercator only. QGIS and ArcGIS Pro both read it.
 */

export const TMS_ID = 'WebMercatorQuad';
export const TMS_CRS_URN = 'urn:ogc:def:crs:EPSG::3857';
export const TILE_FORMAT = 'image/png';
export const DEFAULT_STYLE = 'default';
export const MAX_ZOOM = 22;
const ORIGIN = 20037508.342789244;
/** Scale denominator at z0 for 256 px tiles at the OGC 0.28 mm pixel. */
const SCALE_Z0 = 559082264.0287178;

export interface WmtsLayerInfo {
  /** The public layer name, `gg:L<itemId>__<layerKey>`. */
  name: string;
  title: string;
  description: string;
  /** [west, south, east, north] in degrees, or null when unknown. */
  bbox: [number, number, number, number] | null;
  /** WMS only: false when GetFeatureInfo is not allowed on the layer. */
  queryable?: boolean;
}

export interface WmtsCapabilitiesInput {
  /** Absolute URL of the KVP endpoint, no query string. */
  endpoint: string;
  title: string;
  layers: WmtsLayerInfo[];
  /** True when the list is cut at its limit, which the service description says. */
  truncated?: boolean;
}

function clampBbox(b: WmtsLayerInfo['bbox']): [number, number, number, number] {
  if (!b) return [-180, -85.0511287798, 180, 85.0511287798];
  const [w, s, e, n] = b;
  return [Math.max(-180, w), Math.max(-85.0511287798, s), Math.min(180, e), Math.min(85.0511287798, n)];
}

/** A bbox read from stored layer metadata, or null if it is not four finite degrees. */
export function readBbox4326(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [w, s, e, n] = raw as unknown[];
  if (![w, s, e, n].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const [a, b, c, d] = [w, s, e, n] as number[];
  if (a! > c! || b! > d! || a! < -180 || c! > 180 || b! < -90 || d! > 90) return null;
  return [a!, b!, c!, d!];
}

export function tileMatrixSetXml(): string {
  const rows: string[] = [];
  for (let z = 0; z <= MAX_ZOOM; z++) {
    const n = 2 ** z;
    rows.push(
      `<TileMatrix><ows:Identifier>${z}</ows:Identifier><ScaleDenominator>${SCALE_Z0 / n}</ScaleDenominator>` +
        `<TopLeftCorner>${-ORIGIN} ${ORIGIN}</TopLeftCorner><TileWidth>256</TileWidth><TileHeight>256</TileHeight>` +
        `<MatrixWidth>${n}</MatrixWidth><MatrixHeight>${n}</MatrixHeight></TileMatrix>`,
    );
  }
  return (
    `<TileMatrixSet><ows:Identifier>${TMS_ID}</ows:Identifier><ows:SupportedCRS>${TMS_CRS_URN}</ows:SupportedCRS>` +
    `<WellKnownScaleSet>urn:ogc:def:wkss:OGC:1.0:GoogleMapsCompatible</WellKnownScaleSet>${rows.join('')}</TileMatrixSet>`
  );
}

/** Said in the service description when the list is cut. */
export const TRUNCATED_NOTE = 'Showing the 1,000 most recently updated layers. Use the per-item address for others.';

export function buildCapabilities(input: WmtsCapabilitiesInput): string {
  const ep = escapeXml(input.endpoint);
  const op = (name: string, extra: string) =>
    `<ows:Operation name="${name}"><ows:DCP><ows:HTTP><ows:Get xlink:href="${ep}?"><ows:Constraint name="GetEncoding">` +
    `<ows:AllowedValues><ows:Value>KVP</ows:Value>${extra}</ows:AllowedValues></ows:Constraint></ows:Get></ows:HTTP></ows:DCP></ows:Operation>`;
  const layers = input.layers
    .map((l) => {
      const [w, s, e, n] = clampBbox(l.bbox);
      const name = escapeXml(l.name);
      return (
        `<Layer><ows:Title>${escapeXml(l.title)}</ows:Title><ows:Abstract>${escapeXml(l.description)}</ows:Abstract>` +
        `<ows:WGS84BoundingBox><ows:LowerCorner>${w} ${s}</ows:LowerCorner><ows:UpperCorner>${e} ${n}</ows:UpperCorner></ows:WGS84BoundingBox>` +
        `<ows:Identifier>${name}</ows:Identifier><Style isDefault="true"><ows:Identifier>${DEFAULT_STYLE}</ows:Identifier></Style>` +
        `<Format>${TILE_FORMAT}</Format><TileMatrixSetLink><TileMatrixSet>${TMS_ID}</TileMatrixSet></TileMatrixSetLink>` +
        `<ResourceURL format="${TILE_FORMAT}" resourceType="tile" template="${ep}/tile/${name}/{Style}/{TileMatrixSet}/{TileMatrix}/{TileRow}/{TileCol}.png"/></Layer>`
      );
    })
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Capabilities xmlns="http://www.opengis.net/wmts/1.0" xmlns:ows="http://www.opengis.net/ows/1.1" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.0.0">` +
    `<ows:ServiceIdentification><ows:Title>${escapeXml(input.title)}</ows:Title>${
      input.truncated
        ? `<ows:Abstract>${escapeXml(TRUNCATED_NOTE)}</ows:Abstract>`
        : ''
    }<ows:ServiceType>OGC WMTS</ows:ServiceType>` +
    `<ows:ServiceTypeVersion>1.0.0</ows:ServiceTypeVersion></ows:ServiceIdentification>` +
    `<ows:OperationsMetadata>${op('GetCapabilities', '')}${op('GetTile', '')}</ows:OperationsMetadata>` +
    `<Contents>${layers}${tileMatrixSetXml()}</Contents>` +
    `<ServiceMetadataURL xlink:href="${ep}/1.0.0/WMTSCapabilities.xml"/></Capabilities>\n`
  );
}

export interface GetTileRequest {
  layer: string;
  z: number;
  row: number;
  col: number;
}

const KVP_KEYS = ['service', 'request', 'version', 'layer', 'style', 'format', 'tilematrixset', 'tilematrix', 'tilerow', 'tilecol'] as const;

/** KVP parameter names are case-insensitive. Only the known WMTS keys are copied. */
export function lowerKeys(query: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const known of KVP_KEYS) {
    for (const k of Object.keys(query)) {
      if (k.toLowerCase() !== known) continue;
      const v = query[k];
      const first = Array.isArray(v) ? v[0] : v;
      if (typeof first === 'string') {
        out[known] = first;
        break;
      }
    }
  }
  return out;
}

export type WmtsRequest = { op: 'GetCapabilities' } | ({ op: 'GetTile' } & GetTileRequest);

/** Read and validate a KVP request. Throws OgcServiceError with the right WMTS code. */
export function parseKvp(query: Record<string, unknown>): WmtsRequest {
  const q = lowerKeys(query);
  const service = q['service'];
  if (service === undefined) throw new OgcServiceError('MissingParameterValue', 'SERVICE is required', 'SERVICE');
  if (service.toUpperCase() !== 'WMTS') throw new OgcServiceError('InvalidParameterValue', 'SERVICE must be WMTS', 'SERVICE');
  const request = q['request'];
  if (request === undefined) throw new OgcServiceError('MissingParameterValue', 'REQUEST is required', 'REQUEST');
  if (request.toLowerCase() === 'getcapabilities') return { op: 'GetCapabilities' };
  if (request.toLowerCase() !== 'gettile') throw new OgcServiceError('OperationNotSupported', `${request} is not supported`, 'REQUEST');
  if (q['version'] !== undefined && q['version'] !== '1.0.0') {
    throw new OgcServiceError('InvalidParameterValue', 'Only version 1.0.0 is supported', 'VERSION');
  }
  const need = (k: string, label: string): string => {
    const v = q[k];
    if (v === undefined || v === '') throw new OgcServiceError('MissingParameterValue', `${label} is required`, label);
    return v;
  };
  const layer = need('layer', 'LAYER');
  checkStyle(q['style'] || DEFAULT_STYLE);
  checkFormat(need('format', 'FORMAT'));
  checkTms(need('tilematrixset', 'TILEMATRIXSET'));
  return tileCoords(layer, need('tilematrix', 'TILEMATRIX'), need('tilerow', 'TILEROW'), need('tilecol', 'TILECOL'));
}

export function checkStyle(style: string): void {
  if (style !== '' && style !== DEFAULT_STYLE) throw new OgcServiceError('InvalidParameterValue', `Style ${style.slice(0, 40)} is not defined`, 'STYLE');
}
export function checkFormat(format: string): void {
  if (format.toLowerCase() !== TILE_FORMAT) throw new OgcServiceError('InvalidParameterValue', `Format ${format.slice(0, 40)} is not supported`, 'FORMAT');
}
export function checkTms(tms: string): void {
  if (tms !== TMS_ID) throw new OgcServiceError('InvalidParameterValue', `TileMatrixSet ${tms.slice(0, 40)} is not defined`, 'TILEMATRIXSET');
}

/** Validate tile coordinates against the matrix set. */
export function tileCoords(layer: string, matrix: string, rowStr: string, colStr: string): { op: 'GetTile' } & GetTileRequest {
  const int = (s: string, label: string): number => {
    if (!/^[0-9]{1,9}$/.test(s)) throw new OgcServiceError('InvalidParameterValue', `${label} must be a non-negative integer`, label);
    return Number(s);
  };
  const z = int(matrix, 'TILEMATRIX');
  const row = int(rowStr, 'TILEROW');
  const col = int(colStr, 'TILECOL');
  if (z > MAX_ZOOM) throw new OgcServiceError('TileOutOfRange', `TileMatrix ${z} is outside 0 to ${MAX_ZOOM}`, 'TILEMATRIX');
  if (row >= 2 ** z) throw new OgcServiceError('TileOutOfRange', 'TileRow is outside the matrix', 'TILEROW');
  if (col >= 2 ** z) throw new OgcServiceError('TileOutOfRange', 'TileCol is outside the matrix', 'TILECOL');
  return { op: 'GetTile', layer, z, row, col };
}
