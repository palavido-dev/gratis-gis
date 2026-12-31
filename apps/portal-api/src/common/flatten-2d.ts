// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Heights (Z) and measures (M) on imported geometry.
 *
 * The layer tables hold flat (2D) shapes. A file with heights used to
 * make the whole write fail, because the table that serves reads
 * refuses a shape with a third ordinate. These helpers make the import
 * flatten the shape instead, and hand back what was lost so the import
 * can keep a point's height and measure as plain attribute fields and
 * tell the person what happened to lines and polygons.
 *
 * Nothing here touches the database. Real Z support is a later phase
 * (plan/z-m-values.md).
 */

/** The attribute a point's height is kept in when the layer takes one. */
export const HEIGHT_FIELD = 'z_height';
/** The attribute a point's measure is kept in when the layer takes one. */
export const MEASURE_FIELD = 'measure_m';

type Json = unknown;

interface GeoJsonLike {
  type?: unknown;
  coordinates?: unknown;
  geometries?: unknown;
}

/** One position ([x, y] or [x, y, z]) flattened to [x, y]. */
function flatPosition(p: unknown[]): unknown[] {
  return p.length > 2 ? [p[0], p[1]] : p;
}

/** Rebuild a coordinate tree without third ordinates; reports whether any was there. */
function flatCoords(c: unknown, seen: { z: boolean; real: boolean }): unknown {
  if (!Array.isArray(c)) return c;
  if (c.length > 0 && typeof c[0] === 'number') {
    if (c.length > 2) {
      seen.z = true;
      const h = c[2];
      if (typeof h === 'number' && Number.isFinite(h) && h !== 0) seen.real = true;
    }
    return flatPosition(c);
  }
  const out = new Array<unknown>(c.length);
  for (let i = 0; i < c.length; i += 1) out[i] = flatCoords(c[i], seen);
  return out;
}

export interface FlatShape<G = Json> {
  geometry: G;
  /** True when at least one position carried a third ordinate. */
  hadZ: boolean;
  /**
   * True when one of those was a real height: a number other than 0.
   * A KML written by Google Earth puts 0 after every position, and
   * that is not a height anyone needs back.
   */
  hadHeight: boolean;
}

/**
 * The same GeoJSON geometry with every position cut to [x, y]. The
 * input is not changed. A geometry with no third ordinate comes back
 * as the same object, so the common (flat) case allocates nothing.
 */
export function flattenGeoJson<G extends Json>(geometry: G): FlatShape<G> {
  const g = geometry as GeoJsonLike | null | undefined;
  const flat = { hadZ: false, hadHeight: false };
  if (g === null || typeof g !== 'object') return { geometry, ...flat };
  if (g.type === 'GeometryCollection' && Array.isArray(g.geometries)) {
    let any = false;
    let real = false;
    const members = g.geometries.map((m) => {
      const r = flattenGeoJson(m);
      if (r.hadZ) any = true;
      if (r.hadHeight) real = true;
      return r.geometry;
    });
    if (!any) return { geometry, ...flat };
    return { geometry: { ...(g as object), geometries: members } as G, hadZ: true, hadHeight: real };
  }
  if (!Array.isArray(g.coordinates)) return { geometry, ...flat };
  const seen = { z: false, real: false };
  const coordinates = flatCoords(g.coordinates, seen);
  if (!seen.z) return { geometry, ...flat };
  return { geometry: { ...(g as object), coordinates } as G, hadZ: true, hadHeight: seen.real };
}

/**
 * The height and measure of a point, read from the ISO WKB form OGR
 * gives for a geometry (the only form that carries M through
 * gdal-async). Null for anything that is not a single point, for a
 * dimension the point lacks, and for a value that is not a number.
 */
export function pointHeightAndMeasure(wkb: Uint8Array | null | undefined): {
  z: number | null;
  m: number | null;
} {
  const none = { z: null, m: null };
  if (!wkb || wkb.length < 21) return none;
  const view = new DataView(wkb.buffer, wkb.byteOffset, wkb.byteLength);
  const little = view.getUint8(0) === 1;
  const raw = view.getUint32(1, little);
  // ISO codes add 1000 for Z, 2000 for M, 3000 for both. The older
  // EWKB-style flags (high bits) mean the same.
  const ewkbZ = (raw & 0x80000000) !== 0;
  const ewkbM = (raw & 0x40000000) !== 0;
  const code = raw & 0x0fffffff;
  const iso = Math.floor(code / 1000);
  const base = code % 1000;
  if (base !== 1) return none;
  const hasZ = ewkbZ || iso === 1 || iso === 3;
  const hasM = ewkbM || iso === 2 || iso === 3;
  let at = 5 + 16;
  let z: number | null = null;
  let m: number | null = null;
  if (hasZ) {
    if (wkb.length < at + 8) return none;
    z = view.getFloat64(at, little);
    at += 8;
  }
  if (hasM) {
    if (wkb.length < at + 8) return none;
    m = view.getFloat64(at, little);
  }
  // A shapefile writes "no value" as any number below -1e38.
  const real = (v: number | null): number | null => (v !== null && Number.isFinite(v) && v >= -1e38 ? v : null);
  return { z: real(z), m: real(m) };
}

/** True when a GDAL geometry type code (layer or geometry) names a type with Z. */
export function gdalTypeHasZ(t: number): boolean {
  if (!Number.isFinite(t)) return false;
  if ((t & 0x80000000) !== 0) return true;
  const iso = Math.floor((t & 0x0fffffff) / 1000);
  return iso === 1 || iso === 3;
}

/** True when a GDAL geometry type code names a type with M. */
export function gdalTypeHasM(t: number): boolean {
  if (!Number.isFinite(t)) return false;
  if ((t & 0x40000000) !== 0) return true;
  const iso = Math.floor((t & 0x0fffffff) / 1000);
  return iso === 2 || iso === 3;
}

/** The plain base type of a GDAL code (1 point, 2 line, 3 polygon, 4 multipoint, ...). */
export function gdalBaseType(t: number): number {
  return ((t & 0x0fffffff) % 1000);
}

/** A running tally of what flattening took away, kept per import. */
export class FlattenTally {
  /** Features whose shape lost a height (Z). */
  zFlattened = 0;
  /** Features whose shape lost a measure (M). */
  mFlattened = 0;
  /** Of those, the points whose height went into an attribute field instead. */
  zKept = 0;
  mKept = 0;

  /** The sentence the import result shows, or null when nothing was lost. */
  warning(): string | null {
    const lostZ = this.zFlattened - this.zKept;
    const lostM = this.mFlattened - this.mKept;
    const parts: string[] = [];
    if (this.zKept > 0 || this.mKept > 0) {
      const kept: string[] = [];
      if (this.zKept > 0) kept.push(`heights (kept in the "${HEIGHT_FIELD}" field)`);
      if (this.mKept > 0) kept.push(`measures (kept in the "${MEASURE_FIELD}" field)`);
      parts.push(`Point ${kept.join(' and ')} were kept as attributes.`);
    }
    if (lostZ > 0 || lostM > 0) {
      const what =
        lostZ > 0 && lostM > 0 ? 'heights (Z) and measures (M)' : lostZ > 0 ? 'heights (Z)' : 'measures (M)';
      const n = Math.max(lostZ, lostM);
      parts.push(
        `${n.toLocaleString('en-US')} ${n === 1 ? 'feature' : 'features'} had ${what} that GratisGIS does not store yet. ` +
          'The shapes were imported flat. Your original file still has them.',
      );
    }
    return parts.length === 0 ? null : parts.join(' ');
  }
}
