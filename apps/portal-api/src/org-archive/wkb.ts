// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * GeoJSON geometry to and from WKB, for the GeoParquet layer files.
 *
 * Written here, with no database or DuckDB extension, so the archive
 * code runs the same on every install and the parquet writer and reader
 * need only DuckDB's core. Writes ISO WKB (little endian, a Z coordinate
 * when the GeoJSON has one). Reads ISO and the older EWKB flag style, in
 * either byte order, and ignores M values.
 */

export type GeoJsonGeometry =
  | { type: 'Point'; coordinates: number[] }
  | { type: 'LineString'; coordinates: number[][] }
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPoint'; coordinates: number[][] }
  | { type: 'MultiLineString'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] }
  | { type: 'GeometryCollection'; geometries: GeoJsonGeometry[] };

const TYPE_CODES: Record<GeoJsonGeometry['type'], number> = {
  Point: 1,
  LineString: 2,
  Polygon: 3,
  MultiPoint: 4,
  MultiLineString: 5,
  MultiPolygon: 6,
  GeometryCollection: 7,
};
const TYPE_NAMES: Record<number, GeoJsonGeometry['type']> = {
  1: 'Point',
  2: 'LineString',
  3: 'Polygon',
  4: 'MultiPoint',
  5: 'MultiLineString',
  6: 'MultiPolygon',
  7: 'GeometryCollection',
};

/** Deepest nesting of geometry collections read or written. */
const MAX_DEPTH = 8;

class Sink {
  private chunks: Buffer[] = [];
  u8(v: number): void {
    const b = Buffer.alloc(1);
    b.writeUInt8(v, 0);
    this.chunks.push(b);
  }
  u32(v: number): void {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v, 0);
    this.chunks.push(b);
  }
  f64(v: number): void {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v, 0);
    this.chunks.push(b);
  }
  done(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

function hasZ(g: GeoJsonGeometry): boolean {
  // Any position with a third number makes the whole geometry 3D, so a
  // later Z value is not lost because the first position had none.
  const any = (c: unknown): boolean => {
    if (!Array.isArray(c)) return false;
    if (c.length > 0 && typeof c[0] === 'number') return c.length >= 3 && typeof c[2] === 'number';
    return c.some(any);
  };
  if (g.type === 'GeometryCollection') return g.geometries.some(hasZ);
  return any(g.coordinates);
}

function writePosition(s: Sink, p: number[], z: boolean): void {
  const x = Number(p[0]);
  const y = Number(p[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('A coordinate is not a number.');
  s.f64(x);
  s.f64(y);
  if (z) {
    const zz = Number(p[2]);
    s.f64(Number.isFinite(zz) ? zz : 0);
  }
}

function writeRing(s: Sink, ring: number[][], z: boolean): void {
  s.u32(ring.length);
  for (const p of ring) writePosition(s, p, z);
}

function writeGeometry(s: Sink, g: GeoJsonGeometry, z: boolean, depth: number): void {
  if (depth > MAX_DEPTH) throw new Error('Geometry collections are nested too deeply.');
  const code = TYPE_CODES[g.type];
  if (code === undefined)
    throw new Error(`Unsupported geometry type ${String((g as { type?: unknown }).type)}.`);
  s.u8(1);
  s.u32(code + (z ? 1000 : 0));
  switch (g.type) {
    case 'Point':
      writePosition(s, g.coordinates, z);
      break;
    case 'LineString':
      writeRing(s, g.coordinates, z);
      break;
    case 'Polygon':
      s.u32(g.coordinates.length);
      for (const ring of g.coordinates) writeRing(s, ring, z);
      break;
    case 'MultiPoint':
      s.u32(g.coordinates.length);
      for (const p of g.coordinates)
        writeGeometry(s, { type: 'Point', coordinates: p }, z, depth + 1);
      break;
    case 'MultiLineString':
      s.u32(g.coordinates.length);
      for (const l of g.coordinates)
        writeGeometry(s, { type: 'LineString', coordinates: l }, z, depth + 1);
      break;
    case 'MultiPolygon':
      s.u32(g.coordinates.length);
      for (const poly of g.coordinates)
        writeGeometry(s, { type: 'Polygon', coordinates: poly }, z, depth + 1);
      break;
    case 'GeometryCollection':
      s.u32(g.geometries.length);
      for (const sub of g.geometries) writeGeometry(s, sub, z, depth + 1);
      break;
  }
}

/** GeoJSON geometry to ISO WKB. Throws on a shape it cannot write. */
export function geometryToWkb(g: unknown): Buffer {
  if (!g || typeof g !== 'object' || typeof (g as { type?: unknown }).type !== 'string') {
    throw new Error('Not a GeoJSON geometry.');
  }
  const geom = g as GeoJsonGeometry;
  const s = new Sink();
  writeGeometry(s, geom, hasZ(geom), 0);
  return s.done();
}

class Source {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  private need(n: number): void {
    if (this.pos + n > this.buf.length) throw new Error('The geometry is cut short.');
  }
  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }
  u32(le: boolean): number {
    this.need(4);
    const v = Buffer.from(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
    this.pos += 4;
    return le ? v.readUInt32LE(0) : v.readUInt32BE(0);
  }
  f64(le: boolean): number {
    this.need(8);
    const v = Buffer.from(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return le ? v.readDoubleLE(0) : v.readDoubleBE(0);
  }
  remaining(): number {
    return this.buf.length - this.pos;
  }
}

/** Counts above what the remaining bytes could hold are refused before allocating. */
function checkCount(src: Source, count: number, bytesEach: number): void {
  if (count * bytesEach > src.remaining()) throw new Error('The geometry is cut short.');
}

function readPosition(src: Source, le: boolean, z: boolean, m: boolean): number[] {
  const x = src.f64(le);
  const y = src.f64(le);
  const out = [x, y];
  if (z) out.push(src.f64(le));
  if (m) src.f64(le);
  if (!out.every((n) => Number.isFinite(n))) throw new Error('A coordinate is not a number.');
  return out;
}

function readGeometry(src: Source, depth: number): GeoJsonGeometry {
  if (depth > MAX_DEPTH) throw new Error('Geometry collections are nested too deeply.');
  const order = src.u8();
  if (order !== 0 && order !== 1) throw new Error('Unknown byte order in a geometry.');
  const le = order === 1;
  let raw = src.u32(le);
  let z = false;
  let m = false;
  // EWKB flags.
  if (raw & 0x80000000) z = true;
  if (raw & 0x40000000) m = true;
  const hasSrid = (raw & 0x20000000) !== 0;
  raw &= 0x0fffffff;
  // ISO codes.
  if (raw >= 3000) {
    z = true;
    m = true;
    raw -= 3000;
  } else if (raw >= 2000) {
    m = true;
    raw -= 2000;
  } else if (raw >= 1000) {
    z = true;
    raw -= 1000;
  }
  if (hasSrid) src.u32(le);
  const name = TYPE_NAMES[raw];
  if (!name) throw new Error(`Unsupported geometry type code ${raw}.`);
  const stride = 16 + (z ? 8 : 0) + (m ? 8 : 0);
  const ring = (): number[][] => {
    const n = src.u32(le);
    checkCount(src, n, stride);
    const pts: number[][] = [];
    for (let i = 0; i < n; i++) pts.push(readPosition(src, le, z, m));
    return pts;
  };
  switch (name) {
    case 'Point':
      return { type: 'Point', coordinates: readPosition(src, le, z, m) };
    case 'LineString':
      return { type: 'LineString', coordinates: ring() };
    case 'Polygon': {
      const n = src.u32(le);
      checkCount(src, n, 4);
      const rings: number[][][] = [];
      for (let i = 0; i < n; i++) rings.push(ring());
      return { type: 'Polygon', coordinates: rings };
    }
    default: {
      const n = src.u32(le);
      checkCount(src, n, 5);
      const parts: GeoJsonGeometry[] = [];
      const partType =
        name === 'MultiPoint'
          ? 'Point'
          : name === 'MultiLineString'
            ? 'LineString'
            : name === 'MultiPolygon'
              ? 'Polygon'
              : null;
      for (let i = 0; i < n; i++) {
        const part = readGeometry(src, depth + 1);
        if (partType !== null && part.type !== partType) {
          throw new Error(`A ${name} holds a ${part.type}.`);
        }
        parts.push(part);
      }
      if (name === 'GeometryCollection') return { type: 'GeometryCollection', geometries: parts };
      if (name === 'MultiPoint') {
        return {
          type: 'MultiPoint',
          coordinates: parts.map((p) => (p as { coordinates: number[] }).coordinates),
        };
      }
      if (name === 'MultiLineString') {
        return {
          type: 'MultiLineString',
          coordinates: parts.map((p) => (p as { coordinates: number[][] }).coordinates),
        };
      }
      return {
        type: 'MultiPolygon',
        coordinates: parts.map((p) => (p as { coordinates: number[][][] }).coordinates),
      };
    }
  }
}

/** WKB or EWKB to a GeoJSON geometry. Throws on damaged input. */
export function wkbToGeometry(bytes: Uint8Array): GeoJsonGeometry {
  const src = new Source(bytes);
  const g = readGeometry(src, 0);
  if (src.remaining() !== 0) throw new Error('The geometry has bytes after its end.');
  return g;
}
