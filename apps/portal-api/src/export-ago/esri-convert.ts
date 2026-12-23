// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';

/**
 * Pure conversions from a GratisGIS layer to the shapes ArcGIS Online and
 * Enterprise take (#870): the hosted layer definition, a feature, a
 * geometry. Nothing here touches the network or the database, so the
 * mapping rules are testable on their own.
 *
 * Whatever does not map cleanly is reported through the `note` callback,
 * never dropped quietly.
 */

/** Field that keeps our stable feature id on the other side. */
export const GRATIS_ID_FIELD = 'gratis_id';
const OID_FIELD = 'OBJECTID';
const INT32_MAX = 2_147_483_647;

/** Strings with no declared limit get this width. */
export const DEFAULT_STRING_LENGTH = 4000;

export type EsriGeometryKind =
  | 'esriGeometryPoint'
  | 'esriGeometryPolyline'
  | 'esriGeometryPolygon'
  | null;

export interface EsriField {
  name: string;
  type: string;
  alias: string;
  description?: string;
  nullable: boolean;
  editable: boolean;
  length?: number;
  domain?: unknown;
  defaultValue?: unknown;
}

export interface FieldPlan {
  /** Our field name. */
  source: string;
  /** Name on the other side (a legal ArcGIS field name). */
  target: string;
  field: EsriField;
  kind: FeatureField['type'];
  /** Whole-number column, so a value that is not an int32 must be reported. */
  integer: boolean;
}

export interface LayerPlan {
  geometry: EsriGeometryKind;
  fields: FieldPlan[];
  /** What did not map cleanly, in plain words. */
  notes: string[];
}

const RESERVED = new Set([
  'objectid',
  'fid',
  'shape',
  'shape_length',
  'shape_area',
  'globalid',
  'oid',
  'add',
  'alter',
  'and',
  'between',
  'by',
  'column',
  'create',
  'delete',
  'drop',
  'exists',
  'for',
  'from',
  'group',
  'in',
  'insert',
  'is',
  'like',
  'not',
  'null',
  'or',
  'order',
  'select',
  'set',
  'table',
  'update',
  'values',
  'where',
]);

/** A legal, unique ArcGIS field name for `name`. */
export function esriFieldName(name: string, taken: Set<string>): string {
  let base = name.normalize('NFKD').replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
  if (!base) base = 'field';
  if (/^[0-9]/.test(base)) base = `f_${base}`;
  base = base.slice(0, 60);
  if (RESERVED.has(base.toLowerCase())) base = `${base}_`;
  let out = base;
  for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${base.slice(0, 56)}_${n}`;
  taken.add(out.toLowerCase());
  return out;
}

/** A legal service name: letters, digits, underscore. Uniqueness comes from the caller's suffix. */
export function esriServiceName(title: string, suffix: string): string {
  const stem = title
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return `${stem || 'layer'}_${suffix}`;
}

export function geometryKind(g: 'point' | 'line' | 'polygon' | null): EsriGeometryKind {
  if (g === 'point') return 'esriGeometryPoint';
  if (g === 'line') return 'esriGeometryPolyline';
  if (g === 'polygon') return 'esriGeometryPolygon';
  return null;
}

/** Build the field list of one layer. */
/**
 * A field whose pick list is a shared list item becomes a plain pick list
 * on that item's entries, so it is sent like one written on the field.
 * A list that is not in the organization (or has no entries) is left as
 * a reference, and planLayer says it was not sent.
 */
const MANY_LIST_ENTRIES = 1000;

export function resolvePickListRefs(
  fields: FeatureField[],
  items: ReadonlyArray<{ id: string; type: string; data: unknown }>,
): FeatureField[] {
  return fields.map((f) => {
    const dom = f.domain;
    if (dom?.type !== 'coded-value-ref') return f;
    const list = items.find((i) => i.id === dom.pickListItemId && i.type === 'pick_list');
    const entries = (list?.data as { entries?: unknown } | null | undefined)?.entries;
    if (!Array.isArray(entries)) return f;
    const values = entries.flatMap((e) => {
      if (!e || typeof e !== 'object') return [];
      const v = e as { code?: unknown; label?: unknown };
      if (typeof v.code !== 'string' && typeof v.code !== 'number') return [];
      return [{ code: v.code, label: typeof v.label === 'string' && v.label !== '' ? v.label : String(v.code) }];
    });
    return values.length > 0 ? { ...f, domain: { type: 'coded-value' as const, values } } : f;
  });
}

const MAX_FIELD_DESCRIPTION = 1000;
const MORE_CHOICES = '; and more';

/**
 * Map Viewer keeps a field's description as a small JSON text with the
 * words and a value type, and shows nothing for a plain text. Angle
 * brackets are not allowed in a description, so they become look-alike
 * single quotation marks (so "<5 cm" keeps its meaning, and the signs
 * for less or equal and greater or equal pass through as they are).
 * The whole JSON text stays within the length limit: a long list is cut
 * at the end of an entry and says so.
 */
export function withEsriDescription<T extends { description?: string }>(field: T): T {
  if (!field.description) return field;
  const clean = field.description.replace(/</g, '\u2039').replace(/>/g, '\u203a');
  const wrap = (value: string) => JSON.stringify({ value, fieldValueType: 'typeOrCategory' });
  let out = wrap(clean);
  if (out.length > MAX_FIELD_DESCRIPTION) {
    let value = clean;
    // Leave room for the cut marker, then shorten at an entry boundary.
    let cut = clean.length;
    while (cut > 0) {
      cut = clean.lastIndexOf('; ', cut - 1);
      if (cut < 0) {
        cut = 0;
        break;
      }
      value = clean.slice(0, cut) + MORE_CHOICES;
      if (wrap(value).length <= MAX_FIELD_DESCRIPTION) break;
    }
    if (cut === 0) value = clean.slice(0, MAX_FIELD_DESCRIPTION / 2) + MORE_CHOICES;
    out = wrap(value);
  }
  return { ...field, description: out };
}

export function planLayer(args: {
  geometryType: 'point' | 'line' | 'polygon' | null;
  fields: FeatureField[];
}): LayerPlan {
  const notes: string[] = [];
  const taken = new Set<string>([OID_FIELD.toLowerCase(), GRATIS_ID_FIELD]);
  const fields: FieldPlan[] = [];
  for (const f of args.fields) {
    const target = esriFieldName(f.name, taken);
    if (target !== f.name) notes.push(`Field "${f.name}" is named "${target}" there (names are letters, digits and underscore).`);
    let type: string;
    let integer = false;
    let length: number | undefined;
    let domain: unknown;
    let description: string | undefined;
    switch (f.type) {
      case 'number':
        if (f.storage?.numberKind === 'integer') {
          type = 'esriFieldTypeInteger';
          integer = true;
        } else {
          type = 'esriFieldTypeDouble';
        }
        break;
      case 'boolean':
        // Hosted layers have no yes/no type: a small integer with a
        // yes/no pick list reads the same in a form and a table.
        type = 'esriFieldTypeSmallInteger';
        domain = {
          type: 'codedValue',
          name: `${target}_yesno`.slice(0, 60),
          codedValues: [
            { name: 'No', code: 0 },
            { name: 'Yes', code: 1 },
          ],
        };
        break;
      case 'date':
        type = 'esriFieldTypeDate';
        break;
      case 'multi_select':
        type = 'esriFieldTypeString';
        length = DEFAULT_STRING_LENGTH;
        notes.push(`Field "${f.name}" holds several choices; they are sent as one comma separated text.`);
        break;
      default:
        type = 'esriFieldTypeString';
        length = f.storage?.maxLength ?? DEFAULT_STRING_LENGTH;
    }
    const dom = f.domain;
    if (dom?.type === 'coded-value' && f.type === 'multi_select') {
      notes.push(`The pick list of "${f.name}" was not sent: the field holds several choices as one text. Its choices are listed in the field description.`);
      description = `Choices: ${dom.values.map((v) => `${v.code} = ${v.label}`).join('; ')}`;
    } else if (dom?.type === 'coded-value' && f.type !== 'boolean') {
      const textual = type === 'esriFieldTypeString';
      domain = {
        type: 'codedValue',
        name: `${target}_list`.slice(0, 60),
        codedValues: dom.values.map((v) => ({
          name: String(v.label),
          code: textual ? String(v.code) : Number(v.code),
        })),
      };
      if (!textual && dom.values.some((v) => !Number.isFinite(Number(v.code)))) {
        domain = undefined;
        notes.push(`The pick list of "${f.name}" has codes that are not numbers, so it was not sent.`);
      } else if (integer && dom.values.some((v) => !Number.isInteger(Number(v.code)))) {
        domain = undefined;
        notes.push(`The pick list of "${f.name}" has codes that are not whole numbers, and the field holds whole numbers, so it was not sent.`);
      } else if (dom.values.length > MANY_LIST_ENTRIES) {
        notes.push(`The pick list of "${f.name}" has ${dom.values.length} entries. ArcGIS may refuse or slow down with a list that long.`);
      }
    } else if (dom?.type === 'range' && (type === 'esriFieldTypeDouble' || type === 'esriFieldTypeInteger')) {
      domain = { type: 'range', name: `${target}_range`.slice(0, 60), range: [dom.min, dom.max] };
    } else if (dom?.type === 'coded-value-ref') {
      notes.push(`The pick list of "${f.name}" is a shared list item; it was not sent as a domain.`);
    } else if (dom?.type === 'range') {
      notes.push(`The range of "${f.name}" was not sent (not a number column).`);
    }
    fields.push({
      source: f.name,
      target,
      kind: f.type,
      integer,
      field: {
        name: target,
        type,
        alias: f.label || f.name,
        ...(description ? { description } : {}),
        nullable: f.nullable,
        editable: true,
        ...(length ? { length } : {}),
        ...(domain ? { domain } : {}),
      },
    });
  }
  return { geometry: geometryKind(args.geometryType), fields, notes };
}

/** The layer definition `addToDefinition` takes. */
export function layerDefinition(args: {
  name: string;
  description: string;
  plan: LayerPlan;
  hasAttachments: boolean;
}): Record<string, unknown> {
  const { plan } = args;
  const fields: EsriField[] = [
    { name: OID_FIELD, type: 'esriFieldTypeOID', alias: OID_FIELD, nullable: false, editable: false },
    {
      name: GRATIS_ID_FIELD,
      type: 'esriFieldTypeString',
      alias: 'GratisGIS id',
      nullable: true,
      editable: true,
      length: 36,
    },
    ...plan.fields.map((f) => withEsriDescription(f.field)),
  ];
  return {
    type: plan.geometry ? 'Feature Layer' : 'Table',
    name: args.name,
    description: args.description,
    geometryType: plan.geometry ?? undefined,
    objectIdField: OID_FIELD,
    fields,
    hasAttachments: args.hasAttachments,
    capabilities: 'Create,Delete,Query,Update,Editing,Uploads',
    supportedQueryFormats: 'JSON',
    maxRecordCount: 2000,
    allowGeometryUpdates: plan.geometry !== null,
    ...(plan.geometry ? { extent: { xmin: -180, ymin: -90, xmax: 180, ymax: 90, spatialReference: { wkid: 4326 } } } : {}),
    hasStaticData: false,
    displayField: plan.fields.find((f) => f.field.type === 'esriFieldTypeString')?.target ?? GRATIS_ID_FIELD,
  };
}

// ---------- geometry ----------

type Pos = number[];

function ringArea(ring: Pos[]): number {
  // Shoelace. Positive for counter-clockwise in x/y.
  let a = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    a += ring[i]![0]! * ring[i + 1]![1]! - ring[i + 1]![0]! * ring[i]![1]!;
  }
  return a / 2;
}

function xy(p: Pos): Pos {
  return [p[0]!, p[1]!];
}

function finite(p: unknown): p is Pos {
  return Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

/**
 * GeoJSON geometry to Esri JSON, or null when the feature has none or
 * it cannot be sent. Esri polygons run outer rings clockwise and holes
 * counter-clockwise, the reverse of GeoJSON, and a polygon is one ring
 * list, so MultiPolygon needs no wrapper. Z and M values are dropped.
 */
export function toEsriGeometry(
  geometry: unknown,
  kind: EsriGeometryKind,
  note: (m: string) => void,
): Record<string, unknown> | null {
  if (!geometry || typeof geometry !== 'object' || kind === null) return null;
  const g = geometry as { type?: string; coordinates?: unknown };
  const sr = { wkid: 4326 };
  const c = g.coordinates as unknown;
  if (kind === 'esriGeometryPoint') {
    if (g.type === 'Point' && finite(c)) return { x: c[0], y: c[1], spatialReference: sr };
    if (g.type === 'MultiPoint' && Array.isArray(c) && c.length === 1 && finite(c[0])) {
      return { x: c[0]![0], y: c[0]![1], spatialReference: sr };
    }
    note('A point layer feature that is not a single point was left without a location.');
    return null;
  }
  if (kind === 'esriGeometryPolyline') {
    let paths: Pos[][] = [];
    if (g.type === 'LineString' && Array.isArray(c)) paths = [c as Pos[]];
    else if (g.type === 'MultiLineString' && Array.isArray(c)) paths = c as Pos[][];
    else {
      note('A line layer feature that is not a line was left without a location.');
      return null;
    }
    const clean = paths.map((p) => p.filter(finite).map(xy)).filter((p) => p.length >= 2);
    return clean.length ? { paths: clean, spatialReference: sr } : null;
  }
  let polys: Pos[][][] = [];
  if (g.type === 'Polygon' && Array.isArray(c)) polys = [c as Pos[][]];
  else if (g.type === 'MultiPolygon' && Array.isArray(c)) polys = c as Pos[][][];
  else {
    note('A polygon layer feature that is not a polygon was left without a location.');
    return null;
  }
  const rings: Pos[][] = [];
  for (const poly of polys) {
    poly.forEach((raw, idx) => {
      const ring = raw.filter(finite).map(xy);
      if (ring.length < 4) return;
      const first = ring[0]!;
      const last = ring[ring.length - 1]!;
      if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0]!, first[1]!]);
      const ccw = ringArea(ring) > 0;
      const wantClockwise = idx === 0;
      rings.push(ccw === wantClockwise ? [...ring].reverse() : ring);
    });
  }
  return rings.length ? { rings, spatialReference: sr } : null;
}

// ---------- features ----------

export interface ConvertStats {
  /** Strings cut to the field width, per target field. */
  truncated: Map<string, number>;
  /** Numbers that did not fit a whole-number column, per target field. */
  outOfRange: Map<string, number>;
  /** Stored values missing from the field's pick list, per target field. */
  notInList: Map<string, number>;
  noGeometry: number;
  geometryNotes: Set<string>;
}

export function newConvertStats(): ConvertStats {
  return { truncated: new Map(), outOfRange: new Map(), notInList: new Map(), noGeometry: 0, geometryNotes: new Set() };
}

function bump(m: Map<string, number>, k: string): void {
  m.set(k, (m.get(k) ?? 0) + 1);
}

function dateMs(v: unknown): number | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const listCodes = new WeakMap<object, Set<string | number>>();

function inPickList(domain: unknown, value: unknown): boolean {
  const d = domain as { type?: string; codedValues?: Array<{ code: string | number }> } | undefined;
  if (!d || d.type !== 'codedValue' || !Array.isArray(d.codedValues)) return true;
  let set = listCodes.get(d);
  if (!set) {
    set = new Set(d.codedValues.map((c) => c.code));
    listCodes.set(d, set);
  }
  return set.has(value as string | number);
}

/** One feature in the shape `addFeatures` takes. */
export function toEsriFeature(
  f: FeatureRecord,
  plan: LayerPlan,
  stats: ConvertStats,
): { geometry?: Record<string, unknown>; attributes: Record<string, unknown> } {
  const attributes: Record<string, unknown> = { [GRATIS_ID_FIELD]: f.id };
  for (const fp of plan.fields) {
    const v = f.properties?.[fp.source];
    if (v === null || v === undefined || v === '') {
      attributes[fp.target] = null;
      continue;
    }
    switch (fp.field.type) {
      case 'esriFieldTypeDate': {
        attributes[fp.target] = dateMs(v);
        break;
      }
      case 'esriFieldTypeSmallInteger':
        attributes[fp.target] = v === true || v === 1 || v === 'true' ? 1 : 0;
        break;
      case 'esriFieldTypeInteger': {
        const n = Number(v);
        if (!Number.isFinite(n) || !Number.isInteger(n) || Math.abs(n) > INT32_MAX) {
          bump(stats.outOfRange, fp.target);
          attributes[fp.target] = null;
        } else attributes[fp.target] = n;
        break;
      }
      case 'esriFieldTypeDouble': {
        const n = Number(v);
        attributes[fp.target] = Number.isFinite(n) ? n : null;
        break;
      }
      default: {
        let s = Array.isArray(v) ? v.map(String).join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
        const max = fp.field.length ?? DEFAULT_STRING_LENGTH;
        if (s.length > max) {
          s = s.slice(0, max);
          bump(stats.truncated, fp.target);
        }
        attributes[fp.target] = s;
      }
    }
  }
  for (const fp of plan.fields) {
    const v = attributes[fp.target];
    // The yes/no list is built here, so every value fits it.
    if (v !== null && v !== undefined && fp.kind !== 'boolean' && !inPickList(fp.field.domain, v)) bump(stats.notInList, fp.target);
  }
  const out: { geometry?: Record<string, unknown>; attributes: Record<string, unknown> } = { attributes };
  if (plan.geometry) {
    const geom = toEsriGeometry(f.geometry, plan.geometry, (m) => stats.geometryNotes.add(m));
    if (geom) out.geometry = geom;
    else stats.noGeometry += 1;
  }
  return out;
}

/** Plain-words notes for what a layer's conversion changed. */
export function statNotes(stats: ConvertStats, labelOf: (target: string) => string): string[] {
  const out: string[] = [];
  for (const [t, n] of stats.truncated) out.push(`${n} value(s) of "${labelOf(t)}" were longer than the field width and were cut.`);
  for (const [t, n] of stats.outOfRange) out.push(`${n} value(s) of "${labelOf(t)}" are not whole numbers in range and were left empty.`);
  for (const [t, n] of stats.notInList) out.push(`${n} value(s) of "${labelOf(t)}" are not in its pick list. They are sent as they are, and ArcGIS may show them as invalid.`);
  if (stats.noGeometry > 0) out.push(`${stats.noGeometry} feature(s) have no usable location and were sent without one.`);
  out.push(...stats.geometryNotes);
  return out;
}
