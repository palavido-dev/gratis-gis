// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Row hashes for a data layer, version 2 of the row hash spec
// (plan/arcgis-pro-addin/row-hash-spec.md). A move to GratisGIS checks
// its copy by hashing each row on the portal and again on the other side
// of the move, then comparing the two lists. Two programs (this module
// and the Pro add-in) must produce the same bytes, so nothing here leans
// on a language default: numbers are written as bytes, text as UTF-8,
// dates as whole milliseconds, and coordinates as grid integers.
//
// Pure functions only. The page reader that feeds them is in
// engine/data-layer.ts, the route in features.controller.ts.

import { createHash } from 'node:crypto';

export const ROW_HASH_SPEC = 2;

// ============================================================================
// Kinds and tags
// ============================================================================

export type HashKind =
  | 'text'
  | 'int'
  | 'double'
  | 'datetime'
  | 'dateonly'
  | 'timeonly'
  | 'offsetdatetime'
  | 'guid';

export const KIND_TAG: Readonly<Record<HashKind, number>> = {
  text: 0x01,
  int: 0x02,
  double: 0x03,
  datetime: 0x05,
  dateonly: 0x06,
  timeonly: 0x07,
  offsetdatetime: 0x08,
  guid: 0x09,
};

const TAG_NULL = 0x00;
const TAG_UNFIT = 0xff;

/** What a portal field type may be hashed as. The portal holds time of day and GUIDs as text. */
const KINDS_BY_PORTAL_TYPE: Readonly<Record<string, readonly HashKind[]>> = {
  string: ['text', 'timeonly', 'guid'],
  number: ['int', 'double'],
  date: ['datetime', 'dateonly', 'offsetdatetime'],
};

export function isHashKind(v: string): v is HashKind {
  return Object.prototype.hasOwnProperty.call(KIND_TAG, v);
}

/** The kinds a field of this portal type may be hashed as, or an empty list when it cannot be hashed. */
export function allowedKinds(portalType: string): readonly HashKind[] {
  return KINDS_BY_PORTAL_TYPE[portalType] ?? [];
}

/**
 * The kind a portal field is hashed as when the caller does not say. A number field is a whole number
 * only when the layer says so; the import records a source integer as a plain number.
 */
export function defaultKind(field: {
  type: string;
  storage?: { numberKind?: string; withTime?: boolean } | undefined;
}): HashKind | null {
  switch (field.type) {
    case 'string':
      return 'text';
    case 'number':
      return field.storage?.numberKind === 'integer' ? 'int' : 'double';
    case 'date':
      return field.storage?.withTime === true ? 'datetime' : 'dateonly';
    default:
      return null;
  }
}

/** Fields the portal adds or maintains itself. They are not part of what a move copies. */
export const EXCLUDED_FIELD_NAMES: ReadonlySet<string> = new Set([
  'gps_accuracy_m',
  'gps_below_requirement',
  'submitted_by',
  'submitted_at',
  'shape_length',
  'shape_area',
]);

export function isExcludedField(name: string): boolean {
  if (name.startsWith('_')) return true;
  return EXCLUDED_FIELD_NAMES.has(name.toLowerCase());
}

/** Ascending by UTF-16 code unit, never by culture. */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ============================================================================
// Byte helpers
// ============================================================================

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function i64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(n, 0);
  return b;
}

function sha256Hex(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

// ============================================================================
// Attribute values
// ============================================================================

/**
 * One stored value as the page query reads it: the jsonb type word (`string`, `number`, `boolean`,
 * `null`, `array`, `object`) and the text of the scalar (`->>`), or nothing when the key is absent.
 * Numbers are read as text so a value past 2^53 is never rounded on the way in.
 */
export type RawCell = readonly [jsonType: string | null, text: string | null] | undefined;

export interface EncodedCell {
  bytes: Buffer;
  /** True when the value does not fit its declared kind. The row then never matches. */
  unfit: boolean;
}

const NULL_CELL: EncodedCell = { bytes: Buffer.from([TAG_NULL]), unfit: false };
const UNFIT_CELL: EncodedCell = { bytes: Buffer.from([TAG_UNFIT]), unfit: true };

/**
 * The code points JavaScript's `trim` removes. The import turns a text value that is only these into
 * null, so a hash must do the same on both sides; the set is spelled out because .NET's own idea of
 * white space differs (it lacks U+FEFF and has U+0085 and the controls U+001C to U+001F).
 */
// The control characters are the point: they are white space to `trim`.
// eslint-disable-next-line no-control-regex
const BLANK_RE = /^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*$/;

export function isBlankText(s: string): boolean {
  return BLANK_RE.test(s);
}

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const INT_RE = /^-?[0-9]+$/;
const MAX_EXACT = 2n ** 53n;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

function daysFromCivil(y: number, m: number, d: number): number {
  // Howard Hinnant's algorithm: days since 1970-01-01 in the proleptic Gregorian calendar.
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function daysInMonth(y: number, m: number): number {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
}

/**
 * Milliseconds from the digits after the decimal point of a second. The import rounds a fraction of a
 * second to the nearest millisecond, half up, and never carries into the next second (a value of
 * .9996 is stored as .999), so the hash applies the same rule to the digits it finds.
 */
export function fractionToMillis(digits: string | undefined): number {
  if (digits === undefined || digits === '') return 0;
  const first3 = digits.slice(0, 3).padEnd(3, '0');
  let ms = Number(first3);
  if (digits.length > 3 && digits.charCodeAt(3) >= 0x35) ms += 1;
  return Math.min(999, ms);
}

const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/;

export interface ParsedDateTime {
  /** The instant, whole milliseconds since 1970-01-01T00:00:00Z. Null when the text names no zone. */
  utcMs: bigint | null;
  /** The text's offset in minutes. Null when none was written. */
  offsetMinutes: number | null;
}

/** Reads the ISO text the portal stores. Null when it is not a date and time it can place. */
export function parseStoredDateTime(text: string): ParsedDateTime | null {
  const m = DATE_TIME_RE.exec(text);
  if (!m) return null;
  const [, ys, mos, ds, hs, mis, ss, frac, zone] = m;
  const y = Number(ys);
  const mo = Number(mos);
  const d = Number(ds);
  const h = Number(hs);
  const mi = Number(mis);
  const s = ss === undefined ? 0 : Number(ss);
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
  if (h > 23 || mi > 59 || s > 59) return null;
  const ms = fractionToMillis(frac);
  let offsetMinutes: number | null = null;
  if (zone !== undefined) {
    if (zone === 'Z') offsetMinutes = 0;
    else {
      const sign = zone.startsWith('-') ? -1 : 1;
      const digits = zone.slice(1).replace(':', '');
      const oh = Number(digits.slice(0, 2));
      const om = Number(digits.slice(2, 4));
      if (oh > 23 || om > 59) return null;
      offsetMinutes = sign * (oh * 60 + om);
    }
  }
  const localMs =
    BigInt(daysFromCivil(y, mo, d)) * 86_400_000n + BigInt(((h * 60 + mi) * 60 + s) * 1000 + ms);
  const utcMs = offsetMinutes === null ? null : localMs - BigInt(offsetMinutes) * 60_000n;
  return { utcMs, offsetMinutes };
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_ONLY_RE = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;
const GUID_RE = /^\{?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\}?$/;

function text(bytes: string): Buffer {
  return Buffer.from(bytes, 'utf8');
}

/** One value to its tag byte and value bytes, or the single byte 0xFF when it does not fit its kind. */
export function encodeCell(kind: HashKind, cell: RawCell): EncodedCell {
  if (cell === undefined) return NULL_CELL;
  const [jsonType, raw] = cell;
  if (jsonType === null || jsonType === 'null' || raw === null) return NULL_CELL;
  // The import turns blank text into null, so a blank value that is somehow stored reads as null too.
  if (jsonType === 'string' && isBlankText(raw) && (kind === 'text' || kind === 'timeonly' || kind === 'guid')) {
    return NULL_CELL;
  }
  const tag = KIND_TAG[kind];
  switch (kind) {
    case 'text': {
      if (jsonType !== 'string') return UNFIT_CELL;
      if (LONE_SURROGATE_RE.test(raw) || raw.includes('\u0000')) return UNFIT_CELL;
      const body = text(raw);
      return { bytes: Buffer.concat([Buffer.from([tag]), u32(body.length), body]), unfit: false };
    }
    case 'int': {
      if (jsonType !== 'number' || !INT_RE.test(raw)) return UNFIT_CELL;
      const v = BigInt(raw);
      if (v < INT64_MIN || v > INT64_MAX) return UNFIT_CELL;
      return { bytes: Buffer.concat([Buffer.from([tag]), i64(v)]), unfit: false };
    }
    case 'double': {
      if (jsonType !== 'number') return UNFIT_CELL;
      // A whole number past 2^53 cannot be told from its neighbours once it is a double (two different
      // stored values give the same eight bytes), and the stored digits of a real double that large are
      // the shortest text that reads back to it, not its exact value. So none of them can be compared.
      if (INT_RE.test(raw) && (BigInt(raw) > MAX_EXACT || BigInt(raw) < -MAX_EXACT)) return UNFIT_CELL;
      const n = Number(raw);
      if (!Number.isFinite(n)) return UNFIT_CELL;
      const b = Buffer.alloc(8);
      // Negative zero is written as positive zero.
      b.writeDoubleBE(n === 0 ? 0 : n, 0);
      return { bytes: Buffer.concat([Buffer.from([tag]), b]), unfit: false };
    }
    case 'datetime':
    case 'offsetdatetime': {
      if (jsonType !== 'string') return UNFIT_CELL;
      const p = parseStoredDateTime(raw);
      // A time with no zone is a different moment to every reader: it never fits.
      if (!p || p.utcMs === null || p.offsetMinutes === null) return UNFIT_CELL;
      if (p.utcMs < INT64_MIN || p.utcMs > INT64_MAX) return UNFIT_CELL;
      if (kind === 'datetime') return { bytes: Buffer.concat([Buffer.from([tag]), i64(p.utcMs)]), unfit: false };
      const off = Buffer.alloc(2);
      off.writeInt16BE(p.offsetMinutes, 0);
      return { bytes: Buffer.concat([Buffer.from([tag]), i64(p.utcMs), off]), unfit: false };
    }
    case 'dateonly': {
      if (jsonType !== 'string') return UNFIT_CELL;
      const m = DATE_ONLY_RE.exec(raw);
      if (!m) return UNFIT_CELL;
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return UNFIT_CELL;
      return { bytes: Buffer.concat([Buffer.from([tag]), text(raw)]), unfit: false };
    }
    case 'timeonly': {
      if (jsonType !== 'string') return UNFIT_CELL;
      const m = TIME_ONLY_RE.exec(raw);
      if (!m) return UNFIT_CELL;
      const h = Number(m[1]);
      const mi = Number(m[2]);
      const s = m[3] === undefined ? 0 : Number(m[3]);
      if (h > 23 || mi > 59 || s > 59) return UNFIT_CELL;
      const out = `${m[1]}:${m[2]}:${String(s).padStart(2, '0')}.${String(fractionToMillis(m[4])).padStart(3, '0')}`;
      return { bytes: Buffer.concat([Buffer.from([tag]), text(out)]), unfit: false };
    }
    case 'guid': {
      if (jsonType !== 'string') return UNFIT_CELL;
      const m = GUID_RE.exec(raw);
      if (!m) return UNFIT_CELL;
      return { bytes: Buffer.concat([Buffer.from([tag]), text(m[1]!.toLowerCase())]), unfit: false };
    }
  }
}

export interface HashedField {
  name: string;
  kind: HashKind;
}

export interface AttrHash {
  /** 64 lowercase hex characters, or the word `unfit`. */
  attr: string;
  /** The fields whose value did not fit their kind. A row with any never matches. */
  unfitFields: string[];
  /** The stream the hash was taken over. Kept for tests and the fixture. */
  stream: Buffer;
}

/** The attribute hash of one row. `fields` is hashed in ascending code unit order of name. */
export function hashAttributes(
  fields: readonly HashedField[],
  cells: ReadonlyMap<string, RawCell> | Readonly<Record<string, RawCell>>,
): AttrHash {
  const get = (name: string): RawCell =>
    cells instanceof Map ? cells.get(name) : (cells as Readonly<Record<string, RawCell>>)[name];
  const sorted = [...fields].sort((a, b) => compareCodeUnits(a.name, b.name));
  const parts: Buffer[] = [];
  const unfitFields: string[] = [];
  for (const f of sorted) {
    const e = encodeCell(f.kind, get(f.name));
    if (e.unfit) unfitFields.push(f.name);
    parts.push(e.bytes);
  }
  const stream = Buffer.concat(parts);
  return { attr: unfitFields.length > 0 ? 'unfit' : sha256Hex(stream), unfitFields, stream };
}

// ============================================================================
// Geometry
// ============================================================================

export interface Grid {
  xmin: number;
  ymin: number;
  resolution: number;
}

export type GeomHash =
  | { geom: 'none' | 'null' | 'refused'; stream?: undefined }
  | { geom: string; stream: Buffer };

type Vertex = readonly [number, number];

interface ParsedGeom {
  kind: 1 | 2 | 3;
  /** Points, lines or polygons, each polygon a list of rings, the first one exterior. */
  points: Vertex[];
  lines: Vertex[][];
  polygons: Vertex[][][];
}

class Reader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}
  get done(): boolean {
    return this.pos >= this.buf.length;
  }
  byte(): number {
    return this.buf.readUInt8(this.pos++);
  }
  u32(le: boolean): number {
    const v = le ? this.buf.readUInt32LE(this.pos) : this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  f64(le: boolean): number {
    const v = le ? this.buf.readDoubleLE(this.pos) : this.buf.readDoubleBE(this.pos);
    this.pos += 8;
    return v;
  }
}

/** Reads well known binary. Returns null for a type with curves or a collection, which the hash refuses. */
export function parseWkb(wkb: Buffer): ParsedGeom | null {
  try {
    const r = new Reader(wkb);
    const out: ParsedGeom = { kind: 1, points: [], lines: [], polygons: [] };
    let kindSet = false;
    const readOne = (): boolean => {
      const le = r.byte() === 1;
      const rawType = r.u32(le);
      // Extended (flag bits) and ISO (thousands) forms both mean Z or M when present.
      const flags = rawType & 0xf0000000;
      const iso = Math.floor((rawType & 0x0fffffff) / 1000);
      const hasZ = (flags & 0x80000000) !== 0 || iso === 1 || iso === 3;
      const hasM = (flags & 0x40000000) !== 0 || iso === 2 || iso === 3;
      const hasSrid = (flags & 0x20000000) !== 0;
      const type = (rawType & 0x0fffffff) % 1000;
      if (hasSrid) r.u32(le);
      const dims = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);
      const vertex = (): Vertex => {
        const x = r.f64(le);
        const y = r.f64(le);
        for (let i = 2; i < dims; i++) r.f64(le);
        return [x, y];
      };
      const vertices = (): Vertex[] => {
        const n = r.u32(le);
        const vs: Vertex[] = [];
        for (let i = 0; i < n; i++) vs.push(vertex());
        return vs;
      };
      const polygon = (): Vertex[][] => {
        const n = r.u32(le);
        const rings: Vertex[][] = [];
        for (let i = 0; i < n; i++) rings.push(vertices());
        return rings;
      };
      const want = (k: 1 | 2 | 3): boolean => {
        if (kindSet && out.kind !== k) return false;
        out.kind = k;
        kindSet = true;
        return true;
      };
      switch (type) {
        case 1: {
          if (!want(1)) return false;
          const v = vertex();
          // POINT EMPTY is written as NaN coordinates.
          if (!Number.isNaN(v[0]) || !Number.isNaN(v[1])) out.points.push(v);
          return true;
        }
        case 2:
          if (!want(2)) return false;
          out.lines.push(vertices());
          return true;
        case 3:
          if (!want(3)) return false;
          out.polygons.push(polygon());
          return true;
        case 4:
        case 5:
        case 6: {
          if (!want(type === 4 ? 1 : type === 5 ? 2 : 3)) return false;
          const n = r.u32(le);
          for (let i = 0; i < n; i++) {
            const before = out.kind;
            if (!readOne() || out.kind !== before) return false;
          }
          return true;
        }
        default:
          // Curves, collections, TIN and the rest.
          return false;
      }
    };
    if (!readOne()) return null;
    return out;
  } catch {
    return null;
  }
}

const OFF_GRID_TOLERANCE = 0.001;

/** A vertex as grid integers, or null when it is off the grid or below its origin. */
function toGrid(v: Vertex, g: Grid): [number, number] | null {
  const fx = (v[0] - g.xmin) / g.resolution;
  const fy = (v[1] - g.ymin) / g.resolution;
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
  if (v[0] < g.xmin || v[1] < g.ymin) return null;
  // Both sides read a value that is never negative here, so JavaScript's Math.round (ties toward plus
  // infinity) is the same as rounding ties away from zero.
  const nx = Math.round(fx);
  const ny = Math.round(fy);
  if (Math.abs(fx - nx) > OFF_GRID_TOLERANCE || Math.abs(fy - ny) > OFF_GRID_TOLERANCE) return null;
  if (nx > Number.MAX_SAFE_INTEGER || ny > Number.MAX_SAFE_INTEGER) return null;
  return [nx, ny];
}

function vertexBytes(v: readonly [number, number]): Buffer {
  return Buffer.concat([i64(BigInt(v[0])), i64(BigInt(v[1]))]);
}

function ringBytes(role: 0 | 1, vs: ReadonlyArray<readonly [number, number]>): Buffer {
  return Buffer.concat([Buffer.from([role]), u32(vs.length), ...vs.map(vertexBytes)]);
}

/** Twice the signed area, with exact integers. */
function signedArea2(vs: ReadonlyArray<readonly [number, number]>): bigint {
  let a = 0n;
  for (let i = 0; i < vs.length; i++) {
    const p = vs[i]!;
    const q = vs[(i + 1) % vs.length]!;
    a += BigInt(p[0]) * BigInt(q[1]) - BigInt(q[0]) * BigInt(p[1]);
  }
  return a;
}

function cmpVertex(a: readonly [number, number], b: readonly [number, number]): number {
  return a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] !== b[1] ? (a[1] < b[1] ? -1 : 1) : 0;
}

/**
 * A ring in its one canonical form: closing vertex dropped, counter clockwise, started at its smallest
 * vertex (and when that vertex occurs more than once, at the start that gives the smallest bytes).
 */
export function canonicalRing(role: 0 | 1, closed: ReadonlyArray<readonly [number, number]>): Buffer {
  let vs = closed.slice();
  if (vs.length > 1 && cmpVertex(vs[0]!, vs[vs.length - 1]!) === 0) vs = vs.slice(0, -1);
  if (signedArea2(vs) < 0n) vs = vs.reverse();
  let min = vs[0]!;
  for (const v of vs) if (cmpVertex(v, min) < 0) min = v;
  let best: Buffer | null = null;
  for (let i = 0; i < vs.length; i++) {
    if (cmpVertex(vs[i]!, min) !== 0) continue;
    const rotated = [...vs.slice(i), ...vs.slice(0, i)];
    const bytes = ringBytes(role, rotated);
    if (best === null || Buffer.compare(bytes, best) < 0) best = bytes;
  }
  return best ?? ringBytes(role, vs);
}

/**
 * The geometry hash of one stored shape. `wkb` is the shape as plain two dimensional well known binary,
 * null when the feature has no shape. `grid` is the export's grid; a layer with no geometry passes
 * `hasGeometry: false` and gets the word `none`.
 */
export function hashGeometry(
  wkb: Buffer | null,
  grid: Grid | null,
  hasGeometry = true,
): GeomHash {
  if (!hasGeometry) return { geom: 'none' };
  if (wkb === null) return { geom: 'null' };
  if (grid === null || !(grid.resolution > 0)) return { geom: 'refused' };
  const g = parseWkb(wkb);
  if (!g) return { geom: 'refused' };
  const parts: Buffer[] = [];
  if (g.kind === 1) {
    for (const p of g.points) {
      const gp = toGrid(p, grid);
      if (!gp) return { geom: 'refused' };
      parts.push(vertexBytes(gp));
    }
  } else if (g.kind === 2) {
    for (const line of g.lines) {
      const vs: Array<[number, number]> = [];
      for (const p of line) {
        const gp = toGrid(p, grid);
        if (!gp) return { geom: 'refused' };
        vs.push(gp);
      }
      parts.push(Buffer.concat([u32(vs.length), ...vs.map(vertexBytes)]));
    }
  } else {
    for (const poly of g.polygons) {
      for (let ri = 0; ri < poly.length; ri++) {
        const vs: Array<[number, number]> = [];
        for (const p of poly[ri]!) {
          const gp = toGrid(p, grid);
          if (!gp) return { geom: 'refused' };
          vs.push(gp);
        }
        // The first ring of each polygon is the exterior, the rest are holes.
        parts.push(canonicalRing(ri === 0 ? 0 : 1, vs));
      }
    }
  }
  parts.sort(Buffer.compare);
  const stream = Buffer.concat([Buffer.from([g.kind]), u32(parts.length), ...parts]);
  return { geom: sha256Hex(stream), stream };
}
