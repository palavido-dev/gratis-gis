// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import type { EsriLayerSchema } from '../../featureserver/esri-fields.js';
import type { FilterGeometry } from '../../featureserver/esri-geometry.js';
import type { SpatialRel } from '../../featureserver/esri-query-params.js';
import { lookupField } from '../../featureserver/esri-sql.js';
import type { CmpOp, WhereLiteral, WhereNode } from '../../featureserver/esri-where.js';
import { OgcServiceError } from '../ogc-exception.js';
import { textOf, type OgcXmlNode } from '../ogc-xml.js';
import { readGml, type SrsName } from './gml.js';

/**
 * Filter Encoding 2.0 (the subset QGIS, ArcGIS Pro and GDAL send) turned
 * into what FeatureServerQueryService already runs: a WhereNode tree whose
 * values are all bound parameters, a list of ObjectIDs, and one geometry
 * filter. Nothing here builds SQL text.
 *
 * Not supported, and refused with OptionNotSupported rather than ignored:
 * functions, arithmetic, temporal operators, Disjoint, Equals, Beyond,
 * DWithin, and a spatial or ResourceId operator under Or or Not (the query
 * has one geometry filter and one id list, both ANDed with the rest).
 */

export const FES_NS = 'http://www.opengis.net/fes/2.0';

export interface SpatialFilter {
  geometry: FilterGeometry;
  rel: SpatialRel;
  srs: SrsName;
}

export interface ParsedFilter {
  where: WhereNode;
  objectIds: number[] | null;
  spatial: SpatialFilter | null;
}

const CMP: Record<string, CmpOp> = {
  PropertyIsEqualTo: '=',
  PropertyIsNotEqualTo: '<>',
  PropertyIsLessThan: '<',
  PropertyIsGreaterThan: '>',
  PropertyIsLessThanOrEqualTo: '<=',
  PropertyIsGreaterThanOrEqualTo: '>=',
};

/** FES operator to the relation FeatureServerQueryService tests. Its relations put the query geometry first, so Within and Contains swap. */
const SPATIAL: Record<string, SpatialRel> = {
  BBOX: 'envelope',
  Intersects: 'intersects',
  Within: 'contains',
  Contains: 'within',
  Crosses: 'crosses',
  Overlaps: 'overlaps',
  Touches: 'touches',
};

export const MAX_FILTER_DEPTH = 16;

const unsupported = (what: string) => new OgcServiceError('OptionNotSupported', `${what} is not supported in a filter`, 'Filter');
const invalid = (what: string) => new OgcServiceError('InvalidParameterValue', what, 'Filter');

/** A feature id is `<layer name>.<ObjectID>`; the ObjectID of one for this layer, or null for another layer's. */
export function oidOfResourceId(rid: string, localName: string): number | null {
  const dot = rid.lastIndexOf('.');
  if (dot < 0) return null;
  const prefix = rid.slice(0, dot);
  const bare = prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix;
  if (bare !== localName) return null;
  const n = rid.slice(dot + 1);
  return /^[0-9]{1,15}$/.test(n) ? Number(n) : null;
}

function localField(raw: string): string {
  const t = raw.trim();
  const slash = t.lastIndexOf('/');
  const last = slash >= 0 ? t.slice(slash + 1) : t;
  const colon = last.indexOf(':');
  return colon >= 0 ? last.slice(colon + 1) : last;
}

export function parseFilter(filter: OgcXmlNode, schema: EsriLayerSchema, localName: string): ParsedFilter {
  if (filter.local !== 'Filter') throw invalid('Expected a Filter element');
  const kids = filter.children;
  const out: ParsedFilter = { where: { t: 'const', value: true }, objectIds: null, spatial: null };
  if (kids.length === 0) return out;
  const wheres: WhereNode[] = [];

  const fieldOf = (n: OgcXmlNode) => {
    const ref = n.children.find((c) => c.local === 'ValueReference');
    if (!ref) {
      if (n.children.some((c) => c.local === 'Function')) throw unsupported('A function');
      throw invalid(`${n.local} needs a ValueReference`);
    }
    try {
      const f = lookupField(schema, localField(textOf(ref)));
      return { name: f.name };
    } catch (e) {
      if (e instanceof BadRequestException) throw invalid(e.message);
      throw e;
    }
  };
  const literalOf = (n: OgcXmlNode): WhereLiteral => {
    const lit = n.children.find((c) => c.local === 'Literal');
    if (!lit) throw invalid(`${n.local} needs a Literal`);
    return literal(lit.text.trim(), schema, fieldOf(n).name);
  };

  /** Each part joined by AND. `top` is true while no Or or Not encloses it. */
  const visit = (n: OgcXmlNode, top: boolean, depth: number): void => {
    if (depth > MAX_FILTER_DEPTH) throw invalid('The filter is nested too deeply');
    const name = n.local;
    if (name === 'And' && top) {
      for (const c of n.children) visit(c, true, depth + 1);
      return;
    }
    if (name === 'ResourceId') {
      if (!top) throw unsupported('ResourceId under Or or Not');
      const oid = oidOfResourceId(n.attrs['rid'] ?? '', localName);
      out.objectIds = intersect(out.objectIds, oid === null ? [] : [oid]);
      return;
    }
    if (name in SPATIAL) {
      if (!top) throw unsupported(`${name} under Or or Not`);
      if (out.spatial) throw unsupported('More than one spatial operator');
      const gmlNode = n.children.find((c) => c.ns !== null && c.ns.startsWith('http://www.opengis.net/gml'));
      if (!gmlNode) {
        if (name === 'BBOX') return; // BBOX without a geometry selects everything
        throw invalid(`${name} needs a geometry`);
      }
      const g = readGml(gmlNode);
      out.spatial = {
        geometry: { geojson: JSON.stringify(g.geojson), rings: false, wkid: g.srs.epsg },
        rel: SPATIAL[name]!,
        srs: g.srs,
      };
      return;
    }
    wheres.push(whereOf(n, depth));
  };

  const whereOf = (n: OgcXmlNode, depth: number): WhereNode => {
    if (depth > MAX_FILTER_DEPTH) throw invalid('The filter is nested too deeply');
    const name = n.local;
    if (name === 'And' || name === 'Or') {
      if (n.children.length === 0) throw invalid(`${name} needs operands`);
      const items = n.children.map((c) => {
        if (c.local === 'ResourceId' || c.local in SPATIAL) throw unsupported(`${c.local} under Or or Not`);
        return whereOf(c, depth + 1);
      });
      return { t: name === 'And' ? 'and' : 'or', items };
    }
    if (name === 'Not') {
      const c = n.children[0];
      if (!c || n.children.length !== 1) throw invalid('Not needs one operand');
      if (c.local === 'ResourceId' || c.local in SPATIAL) throw unsupported(`${c.local} under Or or Not`);
      return { t: 'not', item: whereOf(c, depth + 1) };
    }
    if ((CMP[name] !== undefined || name === 'PropertyIsLike' || name === 'PropertyIsBetween') && n.attrs['matchCase'] === 'false') {
      throw unsupported('matchCase="false"');
    }
    const op = CMP[name];
    if (op) return { t: 'cmp', op, field: fieldOf(n), value: literalOf(n) };
    if (name === 'PropertyIsNull') return { t: 'null', field: fieldOf(n), negated: false };
    if (name === 'PropertyIsNil') return { t: 'null', field: fieldOf(n), negated: false };
    if (name === 'PropertyIsLike') {
      const lit = n.children.find((c) => c.local === 'Literal');
      if (!lit) throw invalid('PropertyIsLike needs a Literal');
      for (const a of ['wildCard', 'singleChar', 'escapeChar']) {
        const v = n.attrs[a];
        if (v !== undefined && v.length !== 1) throw unsupported(`A multi-character ${a}`);
      }
      return { t: 'like', field: fieldOf(n), ...likePattern(lit.text, n.attrs['wildCard'] ?? '%', n.attrs['singleChar'] ?? '_', n.attrs['escapeChar'] ?? '\\'), negated: false };
    }
    if (name === 'PropertyIsBetween') {
      const field = fieldOf(n);
      const lo = n.children.find((c) => c.local === 'LowerBoundary')?.children.find((c) => c.local === 'Literal');
      const hi = n.children.find((c) => c.local === 'UpperBoundary')?.children.find((c) => c.local === 'Literal');
      if (!lo || !hi) throw invalid('PropertyIsBetween needs LowerBoundary and UpperBoundary');
      return { t: 'between', field, lo: literal(lo.text.trim(), schema, field.name), hi: literal(hi.text.trim(), schema, field.name), negated: false };
    }
    if (name in SPATIAL || name === 'ResourceId') throw unsupported(`${name} here`);
    throw unsupported(name === 'Function' ? 'A function' : `The operator ${name}`);
  };

  // Several ResourceId children select any of them (a union). Anything else
  // is one expression.
  if (kids.every((c) => c.local === 'ResourceId')) {
    const ids = kids.map((c) => oidOfResourceId(c.attrs['rid'] ?? '', localName)).filter((v): v is number => v !== null);
    out.objectIds = [...new Set(ids)];
    return out;
  }
  if (kids.length !== 1) throw invalid('A Filter holds one expression');
  visit(kids[0]!, true, 1);
  out.where = wheres.length === 0 ? { t: 'const', value: true } : wheres.length === 1 ? wheres[0]! : { t: 'and', items: wheres };
  return out;
}

function intersect(a: number[] | null, b: number[]): number[] {
  if (a === null) return b;
  const s = new Set(b);
  return a.filter((x) => s.has(x));
}

export function literal(text: string, schema: EsriLayerSchema, fieldName: string): WhereLiteral {
  const kind = schema.byLower.get(fieldName.toLowerCase())?.kind;
  if (kind === 'integer' || kind === 'double' || kind === 'oid') {
    const n = Number(text);
    if (text === '' || !Number.isFinite(n)) throw invalid(`${fieldName} is a number field; "${text.slice(0, 40)}" is not a number`);
    return { kind: 'number', value: n };
  }
  if (kind === 'date') return { kind: 'date', value: text };
  return { kind: 'string', value: text };
}

/** FES wildcards to SQL LIKE with a backslash escape, escaping any `%`, `_` and `\` that are literal text. */
export function likePattern(text: string, wild: string, single: string, esc: string): { pattern: string; escape: string } {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (esc !== '' && ch === esc && i + 1 < text.length) {
      const next = text[++i]!;
      out += next === '%' || next === '_' || next === '\\' ? '\\' + next : next;
    } else if (ch === wild) out += '%';
    else if (ch === single) out += '_';
    else if (ch === '%' || ch === '_' || ch === '\\') out += '\\' + ch;
    else out += ch;
  }
  return { pattern: out, escape: '\\' };
}
