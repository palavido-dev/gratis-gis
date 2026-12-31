// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  canonicalRing,
  compareCodeUnits,
  defaultKind,
  encodeCell,
  fractionToMillis,
  hashAttributes,
  hashGeometry,
  isBlankText,
  isExcludedField,
  parseStoredDateTime,
  ROW_HASH_SPEC,
  type Grid,
  type HashKind,
  type RawCell,
} from './row-hash.js';

const FIXTURE = join(__dirname, '../../../../packages/shared-types/fixtures/row-hash-v2.json');

const hex = (b: Buffer): string => b.toString('hex');
const str = (t: string): RawCell => ['string', t];
const num = (t: string): RawCell => ['number', t];

describe('row hash, attribute values (hand checked bytes)', () => {
  it('writes an integer past 2^53 exactly', () => {
    expect(hex(encodeCell('int', num('9007199254740993')).bytes)).toBe('020020000000000001');
    expect(hex(encodeCell('int', num('-9223372036854775808')).bytes)).toBe('028000000000000000');
    expect(hex(encodeCell('int', num('9223372036854775807')).bytes)).toBe('027fffffffffffffff');
  });

  it('stops an integer that is out of range or not whole', () => {
    expect(encodeCell('int', num('9223372036854775808')).unfit).toBe(true);
    expect(encodeCell('int', num('2.5')).unfit).toBe(true);
    expect(encodeCell('int', str('5')).unfit).toBe(true);
  });

  it('tags a whole number in a double field with the bytes of the double', () => {
    expect(hex(encodeCell('double', num('1')).bytes)).toBe('033ff0000000000000');
    expect(hex(encodeCell('double', num('0.1')).bytes)).toBe('033fb999999999999a');
  });

  it('stops a whole number past 2^53 in a double field, and keeps 2^53 itself', () => {
    expect(encodeCell('double', num('9007199254740993')).unfit).toBe(true);
    expect(encodeCell('double', num('-9007199254740993')).unfit).toBe(true);
    expect(encodeCell('double', num('1000000000000000000000')).unfit).toBe(true);
    expect(encodeCell('double', num('9007199254740992')).unfit).toBe(false);
    expect(encodeCell('double', num('-9007199254740992')).unfit).toBe(false);
    expect(encodeCell('double', num('9007199254740991.5')).unfit).toBe(false);
  });

  it('writes negative zero as positive zero and refuses what is not finite', () => {
    expect(hex(encodeCell('double', num('-0')).bytes)).toBe('030000000000000000');
    expect(encodeCell('double', num('1e999')).unfit).toBe(true);
    expect(encodeCell('double', str('1')).unfit).toBe(true);
  });

  it('writes text with its byte length and no normalization', () => {
    expect(hex(encodeCell('text', str('a')).bytes)).toBe('010000000161');
    const nfc = encodeCell('text', str('\u00e9')).bytes;
    const nfd = encodeCell('text', str('e\u0301')).bytes;
    expect(hex(nfc)).toBe('0100000002c3a9');
    expect(nfd.equals(nfc)).toBe(false);
  });

  it('tells null from an empty or blank string by reading blank as null, never as text', () => {
    expect(hex(encodeCell('text', undefined).bytes)).toBe('00');
    expect(hex(encodeCell('text', ['null', null]).bytes)).toBe('00');
    expect(hex(encodeCell('text', str('')).bytes)).toBe('00');
    expect(hex(encodeCell('text', str(' \u00a0\ufeff\t')).bytes)).toBe('00');
    expect(hex(encodeCell('text', str('a ')).bytes)).toBe('01000000026120');
  });

  it('knows the exact white space set the import trims', () => {
    for (const c of ['\u0009', '\u000d', ' ', '\u00a0', '\u1680', '\u2000', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff']) {
      expect(isBlankText(c)).toBe(true);
      expect(c.trim()).toBe('');
    }
    for (const c of ['\u0085', '\u001c', '\u200b', '\u180e', 'a']) {
      expect(isBlankText(c)).toBe(false);
      expect(c.trim() === '').toBe(false);
    }
  });

  it('stops text that cannot be stored or is not text', () => {
    expect(encodeCell('text', str('a\ud800b')).unfit).toBe(true);
    expect(encodeCell('text', num('5')).unfit).toBe(true);
    expect(encodeCell('text', ['boolean', 'true']).unfit).toBe(true);
  });

  it('rounds a fraction of a second to the millisecond the way the import does', () => {
    expect(fractionToMillis('003')).toBe(3);
    expect(fractionToMillis('0067')).toBe(7);
    expect(fractionToMillis('9967')).toBe(997);
    // Never carries into the next second.
    expect(fractionToMillis('9996')).toBe(999);
    expect(fractionToMillis('9995')).toBe(999);
    expect(fractionToMillis('5')).toBe(500);
    expect(fractionToMillis(undefined)).toBe(0);
  });

  it('reads an instant before 1970 without truncating toward zero', () => {
    const p = parseStoredDateTime('1969-12-31T23:59:59.9967Z')!;
    expect(p.utcMs).toBe(-3n);
    expect(hex(encodeCell('datetime', str('1969-12-31T23:59:59.9967Z')).bytes)).toBe('05fffffffffffffffd');
    expect(parseStoredDateTime('1970-01-01T00:00:00Z')!.utcMs).toBe(0n);
    expect(parseStoredDateTime('2026-12-24T17:00:00-07:00')!.utcMs).toBe(BigInt(Date.UTC(2026, 11, 25, 0, 0, 0)));
    expect(parseStoredDateTime('0001-01-01T00:00:00Z')!.utcMs).toBe(-62135596800000n);
  });

  it('keeps the offset of an offset date-time and reads both written forms of it', () => {
    const a = encodeCell('offsetdatetime', str('2026-06-01T12:00:00-07:00'));
    const b = encodeCell('offsetdatetime', str('2026-06-01T12:00:00-0700'));
    expect(hex(a.bytes)).toBe(hex(b.bytes));
    expect(hex(a.bytes).endsWith('fe5c')).toBe(true); // -420 minutes
    const c = encodeCell('offsetdatetime', str('2026-06-01T12:00:00+05:30'));
    expect(hex(c.bytes).endsWith('014a')).toBe(true); // +330 minutes
  });

  it('never fits a time with no zone, a bad calendar day, or a non-date', () => {
    expect(encodeCell('datetime', str('2026-06-01T12:00:00')).unfit).toBe(true);
    expect(encodeCell('datetime', str('2026-02-30T12:00:00Z')).unfit).toBe(true);
    expect(encodeCell('datetime', str('2026-06-01T24:00:00Z')).unfit).toBe(true);
    expect(encodeCell('datetime', str('June 1')).unfit).toBe(true);
    expect(encodeCell('datetime', num('1')).unfit).toBe(true);
  });

  it('writes a date only and a time only in their fixed forms', () => {
    expect(hex(encodeCell('dateonly', str('2026-12-24')).bytes)).toBe(`06${Buffer.from('2026-12-24').toString('hex')}`);
    expect(encodeCell('dateonly', str('2026-12-24T00:00:00')).unfit).toBe(true);
    expect(encodeCell('dateonly', str('2026-02-29')).unfit).toBe(true);
    expect(Buffer.from(encodeCell('timeonly', str('9:00')).bytes.subarray(1)).toString()).toBe('');
    expect(encodeCell('timeonly', str('9:00')).unfit).toBe(true);
    expect(Buffer.from(encodeCell('timeonly', str('09:05')).bytes.subarray(1)).toString()).toBe('09:05:00.000');
    expect(Buffer.from(encodeCell('timeonly', str('09:05:07.1')).bytes.subarray(1)).toString()).toBe('09:05:07.100');
  });

  it('writes a GUID as lowercase text without braces, however it was written', () => {
    const plain = '6f1b6a52-0c3d-4a1e-9a77-1f2e3d4c5b6a';
    const a = encodeCell('guid', str(plain));
    expect(hex(a.bytes)).toBe(`09${Buffer.from(plain).toString('hex')}`);
    expect(hex(encodeCell('guid', str(`{${plain.toUpperCase()}}`)).bytes)).toBe(hex(a.bytes));
    expect(encodeCell('guid', str('not-a-guid')).unfit).toBe(true);
  });

  it('orders fields by UTF-16 code unit and never by culture', () => {
    const names = ['\u00e9', '_x', 'B', 'a'];
    expect(names.sort(compareCodeUnits)).toEqual(['B', '_x', 'a', '\u00e9']);
    const fields = [
      { name: 'b', kind: 'text' as const },
      { name: 'a', kind: 'text' as const },
    ];
    const one = hashAttributes(fields, { a: str('x'), b: str('y') });
    const two = hashAttributes([...fields].reverse(), { a: str('x'), b: str('y') });
    expect(one.attr).toBe(two.attr);
    expect(hex(one.stream)).toBe('010000000178010000000179');
  });

  it('puts the row in the differing list when any field does not fit, even when both sides would match', () => {
    const r = hashAttributes([{ name: 'n', kind: 'int' }], { n: num('2.5') });
    expect(r.attr).toBe('unfit');
    expect(r.unfitFields).toEqual(['n']);
    expect(hex(r.stream)).toBe('ff');
  });

  it('chooses the default kind from the portal type', () => {
    expect(defaultKind({ type: 'string' })).toBe('text');
    expect(defaultKind({ type: 'number' })).toBe('double');
    expect(defaultKind({ type: 'number', storage: { numberKind: 'integer' } })).toBe('int');
    expect(defaultKind({ type: 'date' })).toBe('dateonly');
    expect(defaultKind({ type: 'date', storage: { withTime: true } })).toBe('datetime');
    expect(defaultKind({ type: 'boolean' })).toBeNull();
    expect(defaultKind({ type: 'multi_select' })).toBeNull();
  });

  it('leaves out what the portal adds itself', () => {
    for (const n of ['gps_accuracy_m', 'gps_below_requirement', 'submitted_by', 'submitted_at', 'Shape_Length', 'SHAPE_AREA', '_created_at']) {
      expect(isExcludedField(n)).toBe(true);
    }
    expect(isExcludedField('name')).toBe(false);
  });
});

// ============================================================================
// Geometry
// ============================================================================

const GRID: Grid = { xmin: -400, ymin: -400, resolution: 8.98315284119521e-9 };
type GP = [number, number];

const px = (n: number): number => GRID.xmin + n * GRID.resolution;
const py = (n: number): number => GRID.ymin + n * GRID.resolution;
// A point near (-117, 33) on that grid.
const OX = 31_500_000_000;
const OY = 48_200_000_000;
const gp = (dx: number, dy: number): GP => [OX + dx, OY + dy];

function wkbPoint(le: Buffer[], g: GP): void {
  const b = Buffer.alloc(16);
  b.writeDoubleLE(px(g[0]), 0);
  b.writeDoubleLE(py(g[1]), 8);
  le.push(b);
}

function header(type: number): Buffer {
  const b = Buffer.alloc(5);
  b.writeUInt8(1, 0);
  b.writeUInt32LE(type, 1);
  return b;
}

function count(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function ringWkb(ring: GP[]): Buffer {
  const parts: Buffer[] = [count(ring.length)];
  for (const p of ring) wkbPoint(parts, p);
  return Buffer.concat(parts);
}

function polygonWkb(rings: GP[][], type = 3): Buffer {
  return Buffer.concat([header(type), count(rings.length), ...rings.map(ringWkb)]);
}

function multiPolygonWkb(polys: GP[][][]): Buffer {
  return Buffer.concat([header(6), count(polys.length), ...polys.map((p) => polygonWkb(p))]);
}

function pointWkb(p: GP): Buffer {
  const parts: Buffer[] = [header(1)];
  wkbPoint(parts, p);
  return Buffer.concat(parts);
}

function multiPointWkb(ps: GP[]): Buffer {
  return Buffer.concat([header(4), count(ps.length), ...ps.map(pointWkb)]);
}

function lineWkb(vs: GP[]): Buffer {
  return Buffer.concat([header(2), ringWkb(vs)]);
}

/** Well known binary with extra ordinates (Z, M or both) after each x and y; `type` carries the dimension (1001, 2002, 3003 and so on). */
function ordPoint(parts: Buffer[], g: GP, extra: number): void {
  wkbPoint(parts, g);
  for (let i = 0; i < extra; i++) {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(12.5 + i, 0);
    parts.push(b);
  }
}
function ordPointWkb(type: number, p: GP, extra: number): Buffer {
  const parts: Buffer[] = [header(type)];
  ordPoint(parts, p, extra);
  return Buffer.concat(parts);
}
function ordLineWkb(type: number, vs: GP[], extra: number): Buffer {
  const parts: Buffer[] = [header(type), count(vs.length)];
  for (const v of vs) ordPoint(parts, v, extra);
  return Buffer.concat(parts);
}
function ordPolygonWkb(type: number, rings: GP[][], extra: number): Buffer {
  const parts: Buffer[] = [header(type), count(rings.length)];
  for (const r of rings) {
    parts.push(count(r.length));
    for (const v of r) ordPoint(parts, v, extra);
  }
  return Buffer.concat(parts);
}
/** A point as extended well known binary: the flag bits for an SRID, then the SRID. */
function ewkbPointWkb(p: GP): Buffer {
  const b = Buffer.alloc(9);
  b.writeUInt8(1, 0);
  b.writeUInt32LE((0x20000000 | 1) >>> 0, 1);
  b.writeUInt32LE(4326, 5);
  const parts: Buffer[] = [b];
  wkbPoint(parts, p);
  return Buffer.concat(parts);
}
function bigEndianPolygonWkb(rings: GP[][]): Buffer {
  const parts: Buffer[] = [Buffer.from([0]), Buffer.alloc(4), Buffer.alloc(4)];
  parts[1]!.writeUInt32BE(3, 0);
  parts[2]!.writeUInt32BE(rings.length, 0);
  for (const r of rings) {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(r.length, 0);
    parts.push(c);
    for (const v of r) {
      const b = Buffer.alloc(16);
      b.writeDoubleBE(px(v[0]), 0);
      b.writeDoubleBE(py(v[1]), 8);
      parts.push(b);
    }
  }
  return Buffer.concat(parts);
}
function multiLineWkb(lines: GP[][]): Buffer {
  return Buffer.concat([header(5), count(lines.length), ...lines.map((l) => lineWkb(l))]);
}
const closed = (vs: GP[]): GP[] => [...vs, vs[0]!];
const SQUARE: GP[] = closed([gp(0, 0), gp(100, 0), gp(100, 100), gp(0, 100)]);
const HOLE: GP[] = closed([gp(20, 20), gp(20, 80), gp(80, 80), gp(80, 20)]);

const geomOf = (wkb: Buffer | null): string => hashGeometry(wkb, GRID).geom;

describe('row hash, geometry', () => {
  it('says none for a layer with no geometry and null for a feature with no shape', () => {
    expect(hashGeometry(null, GRID, false).geom).toBe('none');
    expect(hashGeometry(null, GRID).geom).toBe('null');
  });

  it('gives an empty polygon a stream of its own, with no parts', () => {
    const r = hashGeometry(Buffer.concat([header(3), count(0)]), GRID);
    expect(hex(r.stream!)).toBe('0300000000');
  });

  it('hashes a single polygon the same as the multipolygon of it', () => {
    expect(geomOf(polygonWkb([SQUARE]))).toBe(geomOf(multiPolygonWkb([[SQUARE]])));
  });

  it('does not care which way a ring runs, where it starts, or the order of the rings', () => {
    const base = geomOf(polygonWkb([SQUARE, HOLE]));
    const reversedOuter = closed([...SQUARE.slice(0, -1)].reverse());
    const rotatedHole = closed([...HOLE.slice(0, -1).slice(2), ...HOLE.slice(0, -1).slice(0, 2)]);
    expect(geomOf(polygonWkb([reversedOuter, rotatedHole]))).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps a donut apart from a filled shape with a nested ring written as two outer rings', () => {
    const donut = geomOf(polygonWkb([SQUARE, HOLE]));
    const filled = geomOf(multiPolygonWkb([[SQUARE], [HOLE]]));
    expect(filled).not.toBe(donut);
  });

  it('counts a ring written twice, and counts rings across polygons', () => {
    const once = geomOf(polygonWkb([SQUARE]));
    const twice = geomOf(polygonWkb([SQUARE, SQUARE]));
    expect(twice).not.toBe(once);
    const two = hashGeometry(
      multiPolygonWkb([
        [SQUARE, HOLE],
        [closed([gp(200, 0), gp(300, 0), gp(300, 100)]), closed([gp(210, 10), gp(210, 40), gp(240, 10)])],
      ]),
      GRID,
    );
    expect(two.stream!.readUInt32BE(1)).toBe(4);
  });

  it('handles a ring that touches itself at its smallest vertex, whichever copy it starts at', () => {
    const bow: GP[] = [gp(0, 0), gp(50, 50), gp(100, 0), gp(100, 100), gp(50, 50), gp(0, 100)];
    const rotated = [...bow.slice(4), ...bow.slice(0, 4)];
    const a = canonicalRing(0, closed(bow));
    const b = canonicalRing(0, closed(rotated));
    expect(a.equals(b)).toBe(true);
    // Two vertices tie for smallest (the point (50,50) twice is not smallest); use a true tie.
    const tie: GP[] = [gp(0, 0), gp(10, 50), gp(20, 0), gp(10, -50), gp(0, 0), gp(-10, 50), gp(-20, 0), gp(-10, -50)];
    const t1 = canonicalRing(0, closed(tie));
    const t2 = canonicalRing(0, closed([...tie.slice(3), ...tie.slice(0, 3)]));
    expect(t1.equals(t2)).toBe(true);
  });

  it('gives a hole that touches its outer ring at one point the same bytes however it is written', () => {
    const touching = closed([gp(0, 50), gp(40, 30), gp(40, 70)]);
    const a = geomOf(polygonWkb([SQUARE, touching]));
    const b = geomOf(polygonWkb([closed([...SQUARE.slice(0, -1)].reverse()), closed([...touching.slice(0, -1)].reverse())]));
    expect(a).toBe(b);
  });

  it('treats the points of a multipoint as a set, and a line and its reverse as different', () => {
    const p = gp(5, 5);
    const q = gp(9, 9);
    expect(geomOf(multiPointWkb([p, q]))).toBe(geomOf(multiPointWkb([q, p])));
    expect(geomOf(pointWkb(p))).toBe(geomOf(multiPointWkb([p])));
    const line: GP[] = [gp(0, 0), gp(10, 10), gp(20, 5)];
    expect(geomOf(lineWkb(line))).not.toBe(geomOf(lineWkb([...line].reverse())));
  });

  it('refuses a curve, a collection, a point off the grid and a point below the origin', () => {
    expect(geomOf(Buffer.concat([header(8), count(0)]))).toBe('refused');
    expect(geomOf(Buffer.concat([header(7), count(0)]))).toBe('refused');
    const off = Buffer.alloc(16);
    off.writeDoubleLE(px(OX + 0.4), 0);
    off.writeDoubleLE(py(OY), 8);
    expect(geomOf(Buffer.concat([header(1), off]))).toBe('refused');
    const below = Buffer.alloc(16);
    below.writeDoubleLE(-401, 0);
    below.writeDoubleLE(py(OY), 8);
    expect(geomOf(Buffer.concat([header(1), below]))).toBe('refused');
    expect(hashGeometry(pointWkb([OX, OY]), null).geom).toBe('refused');
  });

  it('matches a vertex that is one ulp off its grid point', () => {
    const exact = pointWkb([OX, OY]);
    const nudged = Buffer.from(exact);
    const bits = nudged.readBigUInt64LE(5) + 1n;
    nudged.writeBigUInt64LE(bits, 5);
    expect(nudged.equals(exact)).toBe(false);
    expect(geomOf(nudged)).toBe(geomOf(exact));
  });

  it('reads big endian and Z or M ordinates the same as plain little endian', () => {
    const plain = geomOf(pointWkb([OX, OY]));
    const z = Buffer.alloc(5 + 24);
    z.writeUInt8(1, 0);
    z.writeUInt32LE(1001, 1);
    z.writeDoubleLE(px(OX), 5);
    z.writeDoubleLE(py(OY), 13);
    z.writeDoubleLE(12.5, 21);
    expect(geomOf(z)).toBe(plain);
    const be = Buffer.alloc(21);
    be.writeUInt8(0, 0);
    be.writeUInt32BE(1, 1);
    be.writeDoubleBE(px(OX), 5);
    be.writeDoubleBE(py(OY), 13);
    expect(geomOf(be)).toBe(plain);
  });
});

// ============================================================================
// The shared fixture
// ============================================================================

interface AttrCase {
  name: string;
  note?: string;
  fields: Array<{ name: string; kind: HashKind }>;
  /** What the portal side reads: the jsonb type word and the text of the value. */
  portal: Record<string, [string | null, string | null] | null>;
}

const ATTR_CASES: AttrCase[] = [
  { name: 'int-2-53-plus-1', fields: [{ name: 'n', kind: 'int' }], portal: { n: ['number', '9007199254740993'] } },
  { name: 'int-min', fields: [{ name: 'n', kind: 'int' }], portal: { n: ['number', '-9223372036854775808'] } },
  { name: 'int-max', fields: [{ name: 'n', kind: 'int' }], portal: { n: ['number', '9223372036854775807'] } },
  { name: 'int-given-2.5', note: 'does not fit', fields: [{ name: 'n', kind: 'int' }], portal: { n: ['number', '2.5'] } },
  { name: 'double-whole-number', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '5'] } },
  { name: 'double-negative-zero', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '-0'] } },
  { name: 'double-1e21', note: 'does not fit: a whole number past 2^53 in a double field', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '1000000000000000000000'] } },
  { name: 'double-2-53', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '9007199254740992'] } },
  { name: 'double-2-53-plus-1', note: 'does not fit: it would equal 2^53 as a double', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '9007199254740993'] } },
  { name: 'double-subnormal', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '5e-324'] } },
  { name: 'double-largest', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '1.7976931348623157e308'] } },
  { name: 'double-float32-0.1', note: 'a float32 widened to double', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '0.10000000149011612'] } },
  { name: 'double-numeric-18-2', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '1234567890123.45'] } },
  { name: 'double-infinity', note: 'does not fit', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '1e999'] } },
  { name: 'datetime-sql-0.003', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T12:00:00.003Z'] } },
  { name: 'datetime-sql-0.007', note: 'the source holds 6.67 ms', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T12:00:00.007Z'] } },
  { name: 'datetime-before-1970', note: 'the source holds .9967 of a second', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '1969-12-31T23:59:59.997Z'] } },
  { name: 'datetime-no-zone', note: 'does not fit', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T12:00:00'] } },
  { name: 'offset-minus-7', fields: [{ name: 't', kind: 'offsetdatetime' }], portal: { t: ['string', '2026-06-01T12:00:00-07:00'] } },
  { name: 'offset-plus-5-30', fields: [{ name: 't', kind: 'offsetdatetime' }], portal: { t: ['string', '2026-06-01T12:00:00+05:30'] } },
  { name: 'date-only', fields: [{ name: 'd', kind: 'dateonly' }], portal: { d: ['string', '2026-12-24'] } },
  { name: 'time-only', fields: [{ name: 't', kind: 'timeonly' }], portal: { t: ['string', '09:05:07.1'] } },
  { name: 'guid-lower', fields: [{ name: 'g', kind: 'guid' }], portal: { g: ['string', '6f1b6a52-0c3d-4a1e-9a77-1f2e3d4c5b6a'] } },
  { name: 'guid-braces-upper', note: 'same bytes as guid-lower', fields: [{ name: 'g', kind: 'guid' }], portal: { g: ['string', '{6F1B6A52-0C3D-4A1E-9A77-1F2E3D4C5B6A}'] } },
  { name: 'text-nfc', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', '\u00e9'] } },
  { name: 'text-nfd', note: 'differs from text-nfc', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'e\u0301'] } },
  { name: 'text-padded', note: 'hashed as stored', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'ab   '] } },
  { name: 'text-null', fields: [{ name: 's', kind: 'text' }], portal: { s: ['null', null] } },
  { name: 'text-empty', note: 'the import stores blank text as null, so it equals text-null', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', ''] } },
  { name: 'text-lone-surrogate', note: 'does not fit', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'a\ud800'] } },
  { name: 'text-emoji', note: 'a character outside the basic plane: one surrogate pair, four UTF-8 bytes', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'ok \u{1F600}'] } },
  { name: 'text-lf', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'a\nb'] } },
  { name: 'text-crlf', note: 'differs from text-lf: line breaks are kept as stored', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'a\r\nb'] } },
  { name: 'text-trailing-newline', note: 'a trailing line break is part of the text', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'abc\n'] } },
  { name: 'text-nbsp-only', note: 'blank for the import, so it equals text-null', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', '\u00a0\u00a0'] } },
  { name: 'text-line-separator-only', note: 'blank for the import, so it equals text-null', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', '\u2028'] } },
  { name: 'text-bom-only', note: 'blank for the import (JavaScript trims it, .NET does not), so it equals text-null', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', '\ufeff'] } },
  { name: 'text-nel-only', note: 'NOT blank for the import (JavaScript does not trim U+0085, .NET does), so it is text', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', '\u0085'] } },
  { name: 'text-fs-only', note: 'NOT blank for the import (U+001C is white space in .NET only), so it is text', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', '\u001c'] } },
  { name: 'text-nul', note: 'does not fit: the portal cannot store a NUL', fields: [{ name: 's', kind: 'text' }], portal: { s: ['string', 'a\u0000b'] } },
  { name: 'text-given-a-number', note: 'does not fit', fields: [{ name: 's', kind: 'text' }], portal: { s: ['number', '5'] } },
  { name: 'int-given-a-string', note: 'does not fit', fields: [{ name: 'n', kind: 'int' }], portal: { n: ['string', '5'] } },
  { name: 'int-negative-one', fields: [{ name: 'n', kind: 'int' }], portal: { n: ['number', '-1'] } },
  { name: 'int-past-int64', note: 'does not fit', fields: [{ name: 'n', kind: 'int' }], portal: { n: ['number', '9223372036854775808'] } },
  { name: 'double-0.1-plus-0.2', note: 'the shortest text that reads back to the double; C# must read it to the same bits', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '0.30000000000000004'] } },
  { name: 'double-1e-7', note: 'JavaScript prints it as 1e-7, C# as 1E-07', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '1e-7'] } },
  { name: 'double-small-negative', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '-1.5e-300'] } },
  { name: 'double-2-pow-60', note: 'does not fit: a whole number past 2^53 in a double field', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '1152921504606846976'] } },
  { name: 'double-minus-2-53', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['number', '-9007199254740992'] } },
  { name: 'double-given-a-string', note: 'does not fit', fields: [{ name: 'd', kind: 'double' }], portal: { d: ['string', '1.5'] } },
  { name: 'datetime-rounds-down-at-999', note: '.9996 is stored as .999: no carry into the next second', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T12:00:00.9996Z'] } },
  { name: 'datetime-rounds-half-up', note: '.0005 rounds up to .001', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T12:00:00.0005Z'] } },
  { name: 'datetime-offset-no-colon', note: 'same instant as 12:00:00-07:00 written as 19:00:00Z', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T12:00:00-0700'] } },
  { name: 'datetime-utc-written-as-z', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T19:00:00Z'] } },
  { name: 'datetime-space-separator-no-seconds', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01 12:00-07:00'] } },
  { name: 'datetime-leap-day', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2024-02-29T00:00:00Z'] } },
  { name: 'datetime-not-a-leap-day', note: 'does not fit', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2025-02-29T00:00:00Z'] } },
  { name: 'datetime-hour-24', note: 'does not fit', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-06-01T24:00:00Z'] } },
  { name: 'datetime-year-0001', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '0001-01-01T00:00:00Z'] } },
  { name: 'datetime-year-9999', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '9999-12-31T23:59:59.999Z'] } },
  { name: 'datetime-spring-forward-gap-with-offset', note: 'a wall time that does not exist in Pacific time, written with its offset: an instant like any other', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-03-08T02:30:00-08:00'] } },
  { name: 'datetime-fall-back-first', note: 'the two readings of an overlap differ by an hour', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-11-01T01:30:00-07:00'] } },
  { name: 'datetime-fall-back-second', fields: [{ name: 't', kind: 'datetime' }], portal: { t: ['string', '2026-11-01T01:30:00-08:00'] } },
  { name: 'offset-zero-as-z', fields: [{ name: 't', kind: 'offsetdatetime' }], portal: { t: ['string', '2026-06-01T12:00:00Z'] } },
  { name: 'offset-zero-as-plus-00-00', note: 'same bytes as offset-zero-as-z', fields: [{ name: 't', kind: 'offsetdatetime' }], portal: { t: ['string', '2026-06-01T12:00:00+00:00'] } },
  { name: 'dateonly-bad-day', note: 'does not fit', fields: [{ name: 'd', kind: 'dateonly' }], portal: { d: ['string', '2026-02-30'] } },
  { name: 'dateonly-given-a-time', note: 'does not fit', fields: [{ name: 'd', kind: 'dateonly' }], portal: { d: ['string', '2026-02-03T00:00:00Z'] } },
  { name: 'time-only-no-seconds', fields: [{ name: 't', kind: 'timeonly' }], portal: { t: ['string', '09:05'] } },
  { name: 'time-only-rounds-down-at-999', fields: [{ name: 't', kind: 'timeonly' }], portal: { t: ['string', '09:05:07.9996'] } },
  { name: 'time-only-hour-24', note: 'does not fit', fields: [{ name: 't', kind: 'timeonly' }], portal: { t: ['string', '24:00:00'] } },
  { name: 'guid-not-a-guid', note: 'does not fit', fields: [{ name: 'g', kind: 'guid' }], portal: { g: ['string', 'not-a-guid'] } },
  { name: 'absent-key-is-null', note: 'a field the row does not carry reads as no value', fields: [{ name: 's', kind: 'text' }], portal: { s: null } },
  {
    name: 'mixed-row',
    note: 'several kinds in one row, one of them null',
    fields: [
      { name: 'id', kind: 'int' },
      { name: 'name', kind: 'text' },
      { name: 'ratio', kind: 'double' },
      { name: 'seen', kind: 'datetime' },
      { name: 'note', kind: 'text' },
    ],
    portal: {
      id: ['number', '42'],
      name: ['string', 'Caf\u00e9 \u{1F600}'],
      ratio: ['number', '0.1'],
      seen: ['string', '2026-06-01T12:00:00-07:00'],
      note: ['null', null],
    },
  },
  {
    name: 'field-order',
    note: 'by code unit: B, _x, a, then the accented letter',
    fields: [
      { name: '\u00e9', kind: 'text' },
      { name: 'a', kind: 'text' },
      { name: '_x', kind: 'text' },
      { name: 'B', kind: 'text' },
    ],
    portal: { '\u00e9': ['string', '4'], a: ['string', '3'], _x: ['string', '2'], B: ['string', '1'] },
  },
];

interface GeomCase {
  name: string;
  note?: string;
  /** 'null' and 'none' need no shape. Others name a builder below. */
  build: () => Buffer | null;
  hasGeometry?: boolean;
  /** Names of cases this one must equal, or must differ from. */
  sameAs?: string;
  differsFrom?: string;
}

const GEOM_CASES: GeomCase[] = [
  { name: 'none', build: () => null, hasGeometry: false },
  { name: 'null-shape', build: () => null },
  { name: 'empty-polygon', build: () => Buffer.concat([header(3), count(0)]) },
  { name: 'polygon', build: () => polygonWkb([SQUARE]) },
  { name: 'multipolygon-of-one', build: () => multiPolygonWkb([[SQUARE]]), sameAs: 'polygon' },
  { name: 'polygon-with-hole', build: () => polygonWkb([SQUARE, HOLE]) },
  {
    name: 'polygon-with-hole-turned',
    build: () => polygonWkb([closed([...SQUARE.slice(0, -1)].reverse()), closed([...HOLE.slice(0, -1).slice(1), ...HOLE.slice(0, 1)])]),
    sameAs: 'polygon-with-hole',
  },
  { name: 'polygon-ring-twice', build: () => polygonWkb([SQUARE, SQUARE]), differsFrom: 'polygon' },
  { name: 'two-outer-rings', build: () => multiPolygonWkb([[SQUARE], [HOLE]]), differsFrom: 'polygon-with-hole' },
  {
    name: 'two-polygons-with-holes',
    build: () =>
      multiPolygonWkb([
        [SQUARE, HOLE],
        [closed([gp(200, 0), gp(300, 0), gp(300, 100)]), closed([gp(210, 10), gp(210, 40), gp(240, 10)])],
      ]),
  },
  { name: 'hole-touching-outer', build: () => polygonWkb([SQUARE, closed([gp(0, 50), gp(40, 30), gp(40, 70)])]) },
  { name: 'multipoint', build: () => multiPointWkb([gp(5, 5), gp(9, 9)]) },
  { name: 'multipoint-swapped', build: () => multiPointWkb([gp(9, 9), gp(5, 5)]), sameAs: 'multipoint' },
  { name: 'line', build: () => lineWkb([gp(0, 0), gp(10, 10), gp(20, 5)]) },
  { name: 'line-reversed', build: () => lineWkb([gp(20, 5), gp(10, 10), gp(0, 0)]), differsFrom: 'line' },
  { name: 'curve', build: () => Buffer.concat([header(8), count(0)]) },
  {
    name: 'off-grid-0.4-step',
    build: () => {
      const b = Buffer.alloc(16);
      b.writeDoubleLE(px(OX + 0.4), 0);
      b.writeDoubleLE(py(OY), 8);
      return Buffer.concat([header(1), b]);
    },
  },
  {
    name: 'one-ulp-off-grid',
    build: () => {
      const b = pointWkb([OX, OY]);
      b.writeBigUInt64LE(b.readBigUInt64LE(5) + 1n, 5);
      return b;
    },
    sameAs: 'point',
  },
  { name: 'point', build: () => pointWkb([OX, OY]) },
  { name: 'point-z', note: 'a Z ordinate is read past, never hashed', build: () => ordPointWkb(1001, [OX, OY], 1), sameAs: 'point' },
  { name: 'point-m', build: () => ordPointWkb(2001, [OX, OY], 1), sameAs: 'point' },
  { name: 'point-zm', build: () => ordPointWkb(3001, [OX, OY], 2), sameAs: 'point' },
  { name: 'point-z-extended-flag', note: 'the Z flag in the high bit of the type', build: () => { const b = ordPointWkb(1, [OX, OY], 1); b.writeUInt32LE((0x80000000 | 1) >>> 0, 1); return b; }, sameAs: 'point' },
  { name: 'point-with-srid', note: 'extended well known binary with an SRID', build: () => ewkbPointWkb([OX, OY]), sameAs: 'point' },
  { name: 'line-z', build: () => ordLineWkb(1002, [gp(0, 0), gp(10, 10), gp(20, 5)], 1), sameAs: 'line' },
  { name: 'line-zm', build: () => ordLineWkb(3002, [gp(0, 0), gp(10, 10), gp(20, 5)], 2), sameAs: 'line' },
  { name: 'polygon-z', build: () => ordPolygonWkb(1003, [SQUARE], 1), sameAs: 'polygon' },
  { name: 'polygon-zm-with-hole', build: () => ordPolygonWkb(3003, [SQUARE, HOLE], 2), sameAs: 'polygon-with-hole' },
  { name: 'polygon-big-endian', build: () => bigEndianPolygonWkb([SQUARE]), sameAs: 'polygon' },
  { name: 'multiline', build: () => multiLineWkb([[gp(0, 0), gp(10, 10)], [gp(20, 5), gp(30, 30)]]) },
  { name: 'multiline-swapped', build: () => multiLineWkb([[gp(20, 5), gp(30, 30)], [gp(0, 0), gp(10, 10)]]), sameAs: 'multiline' },
  { name: 'multiline-of-one', build: () => multiLineWkb([[gp(0, 0), gp(10, 10), gp(20, 5)]]), sameAs: 'line' },
  { name: 'multipoint-of-three', build: () => multiPointWkb([gp(1, 1), gp(2, 2), gp(3, 3)]) },
  { name: 'multipoint-same-point-twice', note: 'a point written twice is counted twice', build: () => multiPointWkb([gp(5, 5), gp(5, 5)]), differsFrom: 'point' },
  { name: 'empty-line', build: () => Buffer.concat([header(2), count(0)]) },
  { name: 'empty-multipoint', build: () => Buffer.concat([header(4), count(0)]) },
  { name: 'point-empty-nan', note: 'POINT EMPTY is written as NaN coordinates', build: () => { const b = Buffer.alloc(16); b.writeDoubleLE(NaN, 0); b.writeDoubleLE(NaN, 8); return Buffer.concat([header(1), b]); } },
  { name: 'collection', note: 'a geometry collection is refused', build: () => Buffer.concat([header(7), count(0)]) },
  { name: 'point-below-origin', note: 'left of the grid origin: refused', build: () => { const b = Buffer.alloc(16); b.writeDoubleLE(-400.5, 0); b.writeDoubleLE(py(OY), 8); return Buffer.concat([header(1), b]); } },
];

function buildFixture(): unknown {
  const attributes = ATTR_CASES.map((c) => {
    const cells: Record<string, RawCell> = {};
    for (const [k, v] of Object.entries(c.portal)) cells[k] = v === null ? undefined : (v as RawCell);
    const h = hashAttributes(c.fields, cells);
    return {
      name: c.name,
      ...(c.note ? { note: c.note } : {}),
      fields: c.fields,
      portal: c.portal,
      streamHex: hex(h.stream),
      attr: h.attr,
      unfitFields: h.unfitFields,
    };
  });
  const geometry = GEOM_CASES.map((c) => {
    const wkb = c.build();
    const r = hashGeometry(wkb, GRID, c.hasGeometry ?? true);
    return {
      name: c.name,
      ...(c.note ? { note: c.note } : {}),
      wkbHex: wkb === null ? null : hex(wkb),
      hasGeometry: c.hasGeometry ?? true,
      geom: r.geom,
      streamHex: r.stream ? hex(r.stream) : null,
      ...(c.sameAs ? { sameAs: c.sameAs } : {}),
      ...(c.differsFrom ? { differsFrom: c.differsFrom } : {}),
    };
  });
  return {
    hashSpec: ROW_HASH_SPEC,
    note:
      'Generated by apps/portal-api/src/data-layer/row-hash.spec.ts. Run that spec with UPDATE_ROW_HASH_FIXTURE=1 to write it. ' +
      'The Pro add-in test reads the same file. attributes[].portal is what the server reads (jsonb type word and text); ' +
      'streamHex is the attribute stream and attr its SHA-256. geometry[].wkbHex is the stored shape (usually little endian, two dimensions) ' +
      'and grid is the export grid it is hashed on.',
    grid: {
      xmin: GRID.xmin,
      ymin: GRID.ymin,
      resolution: GRID.resolution,
      xminBits: doubleBits(GRID.xmin),
      yminBits: doubleBits(GRID.ymin),
      resolutionBits: doubleBits(GRID.resolution),
    },
    attributes,
    geometry,
  };
}

function doubleBits(n: number): string {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(n, 0);
  return b.toString('hex');
}

describe('row hash, shared fixture', () => {
  const current = JSON.stringify(buildFixture(), null, 2) + '\n';

  it('is the file the add-in test reads', () => {
    if (process.env.UPDATE_ROW_HASH_FIXTURE === '1') writeFileSync(FIXTURE, current);
    expect(existsSync(FIXTURE)).toBe(true);
    expect(readFileSync(FIXTURE, 'utf8')).toBe(current);
  });

  it('holds the cases that must agree and the cases that must differ', () => {
    const fx = JSON.parse(current) as {
      attributes: Array<{ name: string; attr: string; streamHex: string }>;
      geometry: Array<{ name: string; geom: string; sameAs?: string; differsFrom?: string }>;
    };
    const attr = (n: string) => fx.attributes.find((c) => c.name === n)!;
    const geom = (n: string) => fx.geometry.find((c) => c.name === n)!;
    expect(attr('guid-braces-upper').streamHex).toBe(attr('guid-lower').streamHex);
    expect(attr('text-nfd').streamHex).not.toBe(attr('text-nfc').streamHex);
    expect(attr('text-empty').streamHex).toBe(attr('text-null').streamHex);
    expect(attr('int-given-2.5').attr).toBe('unfit');
    expect(attr('double-infinity').attr).toBe('unfit');
    expect(attr('double-1e21').attr).toBe('unfit');
    expect(attr('double-2-53-plus-1').attr).toBe('unfit');
    expect(attr('double-2-53').attr).not.toBe('unfit');
    expect(attr('datetime-no-zone').attr).toBe('unfit');
    expect(attr('text-lone-surrogate').attr).toBe('unfit');
    expect(attr('datetime-before-1970').streamHex).toBe('05fffffffffffffffd');
    expect(attr('datetime-sql-0.007').streamHex).not.toBe(attr('datetime-sql-0.003').streamHex);
    expect(attr('text-nbsp-only').streamHex).toBe(attr('text-null').streamHex);
    expect(attr('text-line-separator-only').streamHex).toBe(attr('text-null').streamHex);
    expect(attr('text-bom-only').streamHex).toBe(attr('text-null').streamHex);
    expect(attr('text-nel-only').streamHex).not.toBe(attr('text-null').streamHex);
    expect(attr('text-fs-only').streamHex).not.toBe(attr('text-null').streamHex);
    expect(attr('text-crlf').streamHex).not.toBe(attr('text-lf').streamHex);
    expect(attr('absent-key-is-null').streamHex).toBe(attr('text-null').streamHex);
    expect(attr('datetime-offset-no-colon').streamHex).toBe(attr('datetime-utc-written-as-z').streamHex);
    expect(attr('offset-zero-as-z').streamHex).toBe(attr('offset-zero-as-plus-00-00').streamHex);
    expect(attr('datetime-fall-back-first').streamHex).not.toBe(attr('datetime-fall-back-second').streamHex);
    for (const n of ['text-nul', 'text-given-a-number', 'int-given-a-string', 'int-past-int64', 'double-2-pow-60', 'double-given-a-string', 'datetime-not-a-leap-day', 'datetime-hour-24', 'dateonly-bad-day', 'dateonly-given-a-time', 'time-only-hour-24', 'guid-not-a-guid']) {
      expect(attr(n).attr).toBe('unfit');
    }
    expect(geom('collection').geom).toBe('refused');
    expect(geom('point-below-origin').geom).toBe('refused');
    for (const g of fx.geometry) {
      if (g.sameAs) expect(g.geom).toBe(geom(g.sameAs).geom);
      if (g.differsFrom) expect(g.geom).not.toBe(geom(g.differsFrom).geom);
    }
    expect(geom('curve').geom).toBe('refused');
    expect(geom('off-grid-0.4-step').geom).toBe('refused');
    expect(geom('none').geom).toBe('none');
    expect(geom('null-shape').geom).toBe('null');
  });
});
