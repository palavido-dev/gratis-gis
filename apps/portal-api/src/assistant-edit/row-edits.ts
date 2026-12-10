// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import {
  validateFeatureProperties,
  type FeatureField,
  type ResolvedPickLists,
} from '@gratis-gis/shared-types';
import { uuidv7 } from '@gratis-gis/engine';

import { stripUnderscoreKeys } from '../data-layer/features.service.js';
import { FIELD_NAME, valuesEqual, type ChunkFeature } from './bulk-calc.js';

/**
 * The pure part of row edits by id (design note, operations `update`,
 * `add`, `delete`): check the request against the live schema once, then
 * work out, for a chunk of rows read as of the plan instant, what each row
 * would become. No database. Plan counts it; apply writes it.
 */

export type RowScalar = string | number | boolean | null;

export interface UpdateRowsSpec {
  ids: string[];
  set: Record<string, RowScalar>;
  /** A blank or null value is refused unless this is true (and then always needs approval). */
  allowClearing?: boolean | undefined;
}
export interface NewRow {
  /** Not accepted: the portal assigns every new row's id. Present only so a request that sends one is refused clearly. */
  globalId?: string | undefined;
  properties: Record<string, unknown>;
  geometry?: unknown;
}
export interface AddRowsSpec {
  features: NewRow[];
}
export interface DeleteRowsSpec {
  ids: string[];
}

/** Most ids or new rows in one batch. Bigger edits are the filter-based bulk operations. */
export const MAX_ROW_EDITS = 1_000;
/** Most bytes of new rows one plan may store. */
export const MAX_ADD_BYTES = 5_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids as a clean list: UUIDs, no repeats, within the cap. Throws a 400 saying what is wrong. */
export function checkIds(ids: unknown, what = 'ids'): string[] {
  if (!Array.isArray(ids) || ids.length === 0) throw new BadRequestException(`${what} needs at least one feature id.`);
  if (ids.length > MAX_ROW_EDITS) {
    throw new BadRequestException(`${what} may hold at most ${MAX_ROW_EDITS} ids; use a bulk operation for more.`);
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new BadRequestException(`"${String(id).slice(0, 40)}" is not a feature id.`);
    seen.add(id.toLowerCase());
  }
  return [...seen];
}

const isBlank = (v: unknown) => v === null || v === undefined || v === '';

export interface PreparedUpdateRows {
  ids: string[];
  set: Record<string, RowScalar>;
  fields: FeatureField[];
  pickLists: ResolvedPickLists;
  /** True when some value in `set` is blank: the plan then always needs approval. */
  clears: boolean;
}

export function prepareUpdateRows(
  spec: UpdateRowsSpec,
  fields: FeatureField[],
  pickLists: ResolvedPickLists,
  protectedFields: ReadonlySet<string>,
): PreparedUpdateRows {
  const ids = checkIds(spec.ids);
  const entries = Object.entries(spec.set ?? {});
  if (entries.length === 0) throw new BadRequestException('set needs at least one field.');
  if (fields.length === 0) throw new BadRequestException('This layer declares no fields, so there is nothing to check an edit against.');
  let clears = false;
  for (const [name, value] of entries) {
    if (!FIELD_NAME.test(name) || name.startsWith('_') || protectedFields.has(name)) {
      throw new BadRequestException(`"${name}" is a system or protected field and cannot be written by an assistant.`);
    }
    if (!fields.some((f) => f.name === name)) {
      throw new BadRequestException(`This layer has no field called "${name}". Valid fields: ${fields.map((f) => f.name).join(', ')}.`);
    }
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new BadRequestException(`The value for "${name}" must be text, a number, true/false or null.`);
    }
    if (isBlank(value)) {
      if (spec.allowClearing !== true) {
        throw new BadRequestException(`A blank value for "${name}" would clear it. Pass allowClearing to do that on purpose.`);
      }
      clears = true;
    }
  }
  return { ids, set: spec.set, fields, pickLists, clears };
}

export type UpdateOutcome =
  | { kind: 'change'; id: string; head: string | undefined; before: Record<string, unknown>; absent: string[]; properties: Record<string, unknown>; geometry: unknown }
  | { kind: 'unchanged'; id: string }
  | { kind: 'error'; id: string; reason: string };

/** What each row read for an update would become; rows that cannot take the values are errors, never written. */
export function evaluateUpdateRows(p: PreparedUpdateRows, rows: readonly ChunkFeature[]): UpdateOutcome[] {
  const out: UpdateOutcome[] = [];
  const touched = Object.keys(p.set);
  const checkFields = p.fields.filter((f) => touched.includes(f.name));
  for (const r of rows) {
    const check = validateFeatureProperties(checkFields, p.set, { mode: 'patch', pickLists: p.pickLists });
    if (!check.ok) {
      out.push({ kind: 'error', id: r.id, reason: check.violations[0]?.message ?? 'The field cannot hold this value.' });
      continue;
    }
    const beforeEntries: Array<[string, unknown]> = [];
    const absent: string[] = [];
    let changed = false;
    for (const name of touched) {
      const old = r.properties[name];
      const next = check.value[name];
      if (!valuesEqual(old, next)) changed = true;
      if (old === undefined) absent.push(name);
      else beforeEntries.push([name, old]);
    }
    // Built from entries, never by assigning to a name taken from the request.
    const before: Record<string, unknown> = Object.fromEntries(beforeEntries);
    if (!changed) {
      out.push({ kind: 'unchanged', id: r.id });
      continue;
    }
    const head = r.properties['_observation_id'];
    const value: Record<string, unknown> = {
      ...stripUnderscoreKeys(r.properties),
      ...Object.fromEntries(touched.map((name): [string, unknown] => [name, check.value[name]])),
    };
    out.push({ kind: 'change', id: r.id, head: typeof head === 'string' ? head : undefined, before, absent, properties: value, geometry: r.geometry ?? null });
  }
  return out;
}

const FAMILIES: Record<string, string[]> = {
  point: ['Point', 'MultiPoint'],
  line: ['LineString', 'MultiLineString'],
  polygon: ['Polygon', 'MultiPolygon'],
};

export interface PreparedAddRows {
  features: Array<{ globalId: string; properties: Record<string, unknown>; geometry: unknown }>;
  errors: Array<{ index: number; reason: string }>;
}

/**
 * New rows, each validated as a whole record against the layer. A row id is fixed
 * here (and stored in the plan), so a resumed run can never write a row twice.
 */
export function prepareAddRows(
  spec: AddRowsSpec,
  fields: FeatureField[],
  pickLists: ResolvedPickLists,
  geometryType: string | null | undefined,
  isTable: boolean,
): PreparedAddRows {
  if (!Array.isArray(spec.features) || spec.features.length === 0) throw new BadRequestException('features needs at least one row.');
  if (JSON.stringify(spec.features).length > MAX_ADD_BYTES) {
    throw new BadRequestException(`These rows are larger than ${MAX_ADD_BYTES / 1_000_000} MB together; add them in smaller groups or import a file.`);
  }
  if (spec.features.length > MAX_ROW_EDITS) {
    throw new BadRequestException(`features may hold at most ${MAX_ROW_EDITS} rows; import a file for more.`);
  }
  const wanted = geometryType ? (FAMILIES[geometryType] ?? null) : null;
  const features: PreparedAddRows['features'] = [];
  const errors: PreparedAddRows['errors'] = [];
  spec.features.forEach((f, index) => {
    const props = f.properties && typeof f.properties === 'object' ? f.properties : {};
    if (Object.keys(props).some((k) => k.startsWith('_'))) {
      errors.push({ index, reason: 'Properties starting with an underscore are system fields.' });
      return;
    }
    if (f.globalId !== undefined) {
      errors.push({ index, reason: 'Assistants cannot choose ids for new rows; the portal assigns them.' });
      return;
    }
    const id = uuidv7();
    const check = validateFeatureProperties(fields, props, { mode: 'create', pickLists });
    if (!check.ok) {
      errors.push({ index, reason: check.violations[0]?.message ?? 'The row does not fit the layer.' });
      return;
    }
    if (check.unknownFields.length > 0) {
      errors.push({ index, reason: `This layer has no field called "${check.unknownFields[0]}". Valid fields: ${fields.map((x) => x.name).join(', ')}.` });
      return;
    }
    let geometry: unknown = null;
    if (!isTable && f.geometry !== undefined && f.geometry !== null) {
      const g = f.geometry as { type?: unknown; coordinates?: unknown };
      if (typeof g !== 'object' || typeof g.type !== 'string' || !Array.isArray(g.coordinates)) {
        errors.push({ index, reason: 'geometry must be a GeoJSON Point, LineString or Polygon.' });
        return;
      }
      const bad = geometryProblem(g.type, g.coordinates);
      if (bad) {
        errors.push({ index, reason: bad });
        return;
      }
      if (wanted && !wanted.includes(g.type)) {
        errors.push({ index, reason: `This layer holds ${geometryType} geometry, not ${g.type}.` });
        return;
      }
      geometry = f.geometry;
    } else if (isTable && f.geometry) {
      errors.push({ index, reason: 'This is a table; rows have no geometry.' });
      return;
    }
    features.push({ globalId: id, properties: check.value, geometry });
  });
  return { features, errors };
}

const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n);
const position = (p: unknown) => Array.isArray(p) && p.length >= 2 && p.length <= 3 && p.every(finite);

/** A reason when coordinates are not numbers, or a line or ring is too short or not closed; null when fine. */
function geometryProblem(type: string, c: unknown): string | null {
  const ring = (r: unknown) => Array.isArray(r) && r.length >= 4 && r.every(position) && JSON.stringify(r[0]) === JSON.stringify(r[r.length - 1]);
  const line = (l: unknown) => Array.isArray(l) && l.length >= 2 && l.every(position);
  switch (type) {
    case 'Point':
      return position(c) ? null : 'The point needs finite longitude and latitude.';
    case 'MultiPoint':
      return Array.isArray(c) && c.length > 0 && c.every(position) ? null : 'The points need finite coordinates.';
    case 'LineString':
      return line(c) ? null : 'A line needs at least two points with finite coordinates.';
    case 'MultiLineString':
      return Array.isArray(c) && c.length > 0 && c.every(line) ? null : 'Each line needs at least two points with finite coordinates.';
    case 'Polygon':
      return Array.isArray(c) && c.length > 0 && c.every(ring) ? null : 'A polygon ring needs at least four points with finite coordinates, the last equal to the first.';
    case 'MultiPolygon':
      return Array.isArray(c) && c.length > 0 && c.every((poly) => Array.isArray(poly) && poly.length > 0 && poly.every(ring))
        ? null
        : 'Each polygon ring needs at least four points with finite coordinates, the last equal to the first.';
    default:
      return `${type} geometry is not supported.`;
  }
}
