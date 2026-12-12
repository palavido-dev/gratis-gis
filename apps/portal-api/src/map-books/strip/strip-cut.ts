// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Strip map page cutting from lines in longitude and latitude (map book
// slice M1b). Orients and densifies each line, cuts it into runs that each
// get their own local transverse Mercator plane (scale exactly 1 on its
// central meridian, so page sizes are true ground meters; a page 150 km
// off that meridian is 0.03 percent long, well inside the scale drift limit),
// runs the walk
// from strip-walk.ts in that plane, and converts every page back to WGS84.
//
// Nothing here touches the database, the network or the clock.

import { MAP_BOOK_MAX_PAGES } from '@gratis-gis/shared-types';
import Geodesic from 'geographiclib-geodesic';
import proj4 from 'proj4';

import { buildPoly, normalizeDeg } from './strip-geometry.js';
import type { Poly } from './strip-geometry.js';
import { walkStrip } from './strip-walk.js';
import type { LocalPage, WalkParams } from './strip-walk.js';
import type {
  LonLat,
  Strip,
  StripBook,
  StripCut,
  StripLineInput,
  StripPage,
  StripParams,
  Vec,
} from './strip-types.js';
import { StripInputError, StripTimeoutError } from './strip-types.js';

const geod = Geodesic.Geodesic.WGS84;

/** Longest stretch between two vertices kept as drawn; longer ones are split. */
const MAX_SEGMENT_M = 2_000;
/** A run is split again when it strays farther than this from its central meridian. */
const MAX_RUN_EASTING_M = 150_000;
const DEFAULT_MAX_RUN_M = 200_000;

/** Which way the line is drawn once the start end rule is applied. */
export function orientLine(
  coords: LonLat[],
  params: Pick<StripParams, 'startEnd' | 'reverse'>,
): LonLat[] {
  if (coords.length < 2) return coords.slice();
  const mode = params.startEnd ?? 'auto';
  let out = coords.slice();
  if (mode !== 'as-drawn') {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    // Longitudes unwrapped around the first point so a line over the
    // antimeridian still compares correctly.
    const lonOf = (c: LonLat) => first[0] + ((((c[0] - first[0]) % 360) + 540) % 360) - 180;
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const c of out) {
      const lon = lonOf(c);
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (c[1] < minLat) minLat = c[1];
      if (c[1] > maxLat) maxLat = c[1];
    }
    const midLat = (minLat + maxLat) / 2;
    const dxM = (maxLon - minLon) * Math.cos((midLat * Math.PI) / 180) * 111_320;
    const dyM = (maxLat - minLat) * 110_574;
    const by = mode === 'auto' ? (dyM > dxM ? 'north' : 'west') : mode;
    let flip = false;
    if (by === 'west') flip = lonOf(last) < lonOf(first);
    else flip = last[1] > first[1];
    if (flip) out = out.reverse();
  }
  if (params.reverse) out = out.reverse();
  return out;
}

interface Frame {
  toLocal(c: LonLat): Vec;
  toLonLat(v: Vec): LonLat;
}

function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Longitudes made continuous (a line over the antimeridian runs on past 180 instead of jumping). */
function unwrap(coords: LonLat[]): LonLat[] {
  const out: LonLat[] = [];
  for (const c of coords) {
    const prev = out[out.length - 1];
    out.push(
      prev ? [prev[0] + ((((c[0] - prev[0]) % 360) + 540) % 360) - 180, c[1]] : [c[0], c[1]],
    );
  }
  return out;
}

function makeFrame(lon0: number, lat0: number): Frame {
  const def = `+proj=tmerc +lat_0=${lat0} +lon_0=${lon0} +k=1 +x_0=0 +y_0=0 +ellps=WGS84 +units=m +no_defs`;
  const conv = proj4('WGS84', def);
  return {
    toLocal(c) {
      const [x, y] = conv.forward([c[0], c[1]]) as [number, number];
      return { x, y };
    },
    toLonLat(v) {
      const [lon, lat] = conv.inverse([v.x, v.y]) as [number, number];
      return [normalizeLon(lon), lat];
    },
  };
}

/** Adds vertices so no segment is longer than MAX_SEGMENT_M, straight in lon/lat like the map draws it. */
function densify(coords: LonLat[]): LonLat[] {
  const out: LonLat[] = [coords[0]!];
  for (let i = 1; i < coords.length; i++) {
    const a = out[out.length - 1]!;
    const b = coords[i]!;
    const d = geod.Inverse(a[1], a[0], b[1], b[0]).s12 ?? 0;
    const parts = Math.max(1, Math.ceil(d / MAX_SEGMENT_M));
    for (let k = 1; k <= parts; k++) {
      out.push(
        k === parts ? b : [a[0] + ((b[0] - a[0]) * k) / parts, a[1] + ((b[1] - a[1]) * k) / parts],
      );
    }
  }
  return out;
}

function dropRepeats(coords: LonLat[]): LonLat[] {
  const out: LonLat[] = [];
  for (const c of coords) {
    const last = out[out.length - 1];
    if (last && last[0] === c[0] && last[1] === c[1]) continue;
    out.push(c);
  }
  return out;
}

/** Cumulative geodesic length at each vertex. */
function cumulative(coords: LonLat[]): number[] {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1]!;
    const b = coords[i]!;
    cum.push(cum[i - 1]! + (geod.Inverse(a[1], a[0], b[1], b[0]).s12 ?? 0));
  }
  return cum;
}

interface Run {
  /** First and last vertex index of the run in the densified line (inclusive). */
  i0: number;
  i1: number;
}

/** Splits the vertex range into runs short enough for one local plane. */
function splitRuns(coords: LonLat[], cum: number[], maxRunM: number): Run[] {
  const runs: Run[] = [];
  const last = coords.length - 1;
  let i0 = 0;
  for (let i = 1; i <= last; i++) {
    if (cum[i]! - cum[i0]! >= maxRunM && i < last) {
      runs.push({ i0, i1: i });
      i0 = i;
    }
  }
  runs.push({ i0, i1: last });
  // Merge a tiny leftover run into the one before it.
  if (runs.length > 1) {
    const tail = runs[runs.length - 1]!;
    if (cum[tail.i1]! - cum[tail.i0]! < maxRunM * 0.1) {
      runs.pop();
      runs[runs.length - 1]!.i1 = tail.i1;
    }
  }
  return runs.flatMap((r) => ensureNarrow(coords, r));
}

/** Splits a run again when it strays too far from its own central meridian. */
function ensureNarrow(coords: LonLat[], run: Run): Run[] {
  const mid = coords[(run.i0 + run.i1) >> 1]!;
  const f = makeFrame(mid[0], mid[1]);
  let worst = 0;
  for (let i = run.i0; i <= run.i1; i++) worst = Math.max(worst, Math.abs(f.toLocal(coords[i]!).x));
  if (worst <= MAX_RUN_EASTING_M || run.i1 - run.i0 < 2) return [run];
  const m = (run.i0 + run.i1) >> 1;
  return [
    ...ensureNarrow(coords, { i0: run.i0, i1: m }),
    ...ensureNarrow(coords, { i0: m, i1: run.i1 }),
  ];
}

function azimuthOf(frame: Frame, at: Vec, dir: Vec): number {
  const a = frame.toLonLat(at);
  const b = frame.toLonLat({ x: at.x + dir.x * 100, y: at.y + dir.y * 100 });
  return normalizeDeg(geod.Inverse(a[1], a[0], b[1], b[0]).azi1 ?? 0);
}

/** Cuts every line into strip map pages. Lines are numbered continuously. */
export function cutStripMaps(lines: StripLineInput[], params: StripParams): StripBook {
  const direction = params.direction ?? 'across';
  const A = direction === 'across' ? params.frameWidthM : params.frameHeightM;
  const B = direction === 'across' ? params.frameHeightM : params.frameWidthM;
  if (!(A > 0) || !(B > 0)) throw new StripInputError('The map frame must have a positive size.');
  const walkBase: Omit<WalkParams, 'maxPages'> = {
    alongM: A,
    acrossM: B,
    overlapFraction: params.overlapFraction ?? 0.1,
    bandFraction: params.bandFraction ?? 0.8,
    minLengthFraction: params.minLengthFraction ?? 0.4,
    deadline: params.deadline,
  };
  if (walkBase.overlapFraction < 0 || walkBase.overlapFraction >= 0.4) {
    throw new StripInputError('overlapFraction must be at least 0 and below 0.4.');
  }
  if (walkBase.bandFraction <= 0 || walkBase.bandFraction > 1) {
    throw new StripInputError('bandFraction must be above 0 and at most 1.');
  }
  if (walkBase.minLengthFraction <= 0 || walkBase.minLengthFraction > 1) {
    throw new StripInputError('minLengthFraction must be above 0 and at most 1.');
  }
  const maxRunM = params.maxRunLengthM ?? DEFAULT_MAX_RUN_M;
  const firstNumber = params.firstPageNumber ?? 1;

  const strips: Strip[] = [];
  const all: StripPage[] = [];
  let exceeded = false;

  const checkTime = () => {
    if (params.deadline !== undefined && Date.now() > params.deadline) {
      throw new StripTimeoutError('Planning the strip pages took too long.');
    }
  };

  lines.forEach((line, index) => {
    checkTime();
    const base = {
      index,
      id: line.id,
      name: line.name,
      lineNumber: index + 1,
      lineCount: lines.length,
    };
    const oriented = dropRepeats(unwrap(orientLine(line.coordinates, params)));
    if (exceeded || oriented.length < 2) {
      strips.push({
        ...base,
        coordinates: oriented.map(([lon, lat]) => [normalizeLon(lon), lat] as LonLat),
        lengthM: 0,
        pages: [],
        skipped: 'too_few_points',
      });
      return;
    }
    const coords = densify(oriented);
    const cum = cumulative(coords);
    checkTime();
    const lengthM = cum[cum.length - 1]!;
    if (lengthM < 1e-3) {
      strips.push({
        ...base,
        coordinates: oriented.map(([lon, lat]) => [normalizeLon(lon), lat] as LonLat),
        lengthM: 0,
        pages: [],
        skipped: 'zero_length',
      });
      return;
    }

    const pages: StripPage[] = [];
    let g = 0;
    let dist = 0;
    for (const run of splitRuns(coords, cum, maxRunM)) {
      checkTime();
      const remaining = (params.maxPages ?? MAP_BOOK_MAX_PAGES) - all.length - pages.length;
      const out = cutRun(
        coords,
        cum,
        run,
        { A, B, direction, walk: walkBase, maxPages: remaining, offsetM: 0 },
        g,
        dist,
      );
      g = out.nextG;
      dist = out.nextDist;
      for (const pg of out.pages) pages.push(pg);
      if (out.exceeded) {
        exceeded = true;
        break;
      }
    }
    pages.forEach((p, i) => {
      p.stripIndex = index;
      p.indexInStrip = i + 1;
      p.pageNumber = firstNumber + all.length + i;
      p.previousPage = i > 0 ? p.pageNumber - 1 : null;
      p.nextPage = i < pages.length - 1 ? p.pageNumber + 1 : null;
    });
    for (const pg of pages) all.push(pg);
    strips.push({
      ...base,
      coordinates: oriented.map(([lon, lat]) => [normalizeLon(lon), lat] as LonLat),
      lengthM,
      pages,
    });
  });

  return { strips, pages: all, exceededMaxPages: exceeded };
}

interface RunOptions {
  A: number;
  B: number;
  direction: 'across' | 'down';
  walk: Omit<WalkParams, 'maxPages'>;
  maxPages: number | undefined;
  offsetM: number;
}

function cutRun(
  coords: LonLat[],
  cum: number[],
  run: Run,
  o: RunOptions,
  startG: number,
  startDist: number,
) {
  const last = coords.length - 1;
  if (startG >= cum[run.i1]! - 1e-6 && run.i1 < last) {
    // The previous run's last page already reached past this whole run.
    return { pages: [] as StripPage[], nextG: startG, nextDist: startDist, exceeded: false };
  }
  const mid = coords[(run.i0 + run.i1) >> 1]!;
  const frame = makeFrame(mid[0], mid[1]);

  // The walk starts where the previous run's last page ended (which can be
  // a little past the join), so no sliver page appears at a frame change.
  let i0 = run.i0;
  while (i0 < run.i1 - 1 && cum[i0 + 1]! <= startG) i0++;

  // Lend the run a frame length of its neighbors so pages at the run edge
  // see the line continue, and so the edge counts as a real cut.
  let j0 = i0;
  while (j0 > 0 && cum[i0]! - cum[j0]! < o.A) j0--;
  let j1 = run.i1;
  while (j1 < last && cum[j1]! - cum[run.i1]! < o.A) j1++;

  const local = coords.slice(j0, j1 + 1).map((c) => frame.toLocal(c));
  const poly: Poly = buildPoly(local);
  const segLocal = Math.hypot(
    local[i0 - j0 + 1]!.x - local[i0 - j0]!.x,
    local[i0 - j0 + 1]!.y - local[i0 - j0]!.y,
  );
  const segGeo = cum[i0 + 1]! - cum[i0]!;
  const startS =
    pathLength(local, 0, i0 - j0) + (segGeo > 0 ? ((startG - cum[i0]!) * segLocal) / segGeo : 0);
  const endS = pathLength(local, 0, run.i1 - j0);
  const lineEndInPoly = j1 === last;

  const walked = walkStrip(
    poly,
    {
      startS,
      endS: poly.total,
      stopS: endS,
      startIsCut: startG > 1e-6,
      endIsCut: !lineEndInPoly,
    },
    { ...o.walk, maxPages: o.maxPages },
  );
  const pages = walked.pages.map((lp) => toPage(lp, frame, { ...o, offsetM: startDist }, startS));
  const lastPage = walked.pages[walked.pages.length - 1];
  const nextG = lineEndInPoly || !lastPage ? cum[last]! : cum[run.i1]! + (lastPage.s1 - endS);
  const nextDist = pages.length ? pages[pages.length - 1]!.endDistanceM : startDist;
  return { pages, nextG, nextDist, exceeded: walked.exceededMaxPages };
}

function pathLength(pts: Vec[], from: number, to: number): number {
  let s = 0;
  for (let i = from + 1; i <= to; i++)
    s += Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
  return s;
}

function toPage(lp: LocalPage, frame: Frame, o: RunOptions, runStartS: number): StripPage {
  const across = o.direction === 'across';
  const W = across ? o.A : o.B;
  const H = across ? o.B : o.A;
  // Up and right on the page, as unit vectors in the local plane.
  const up = across ? lp.n : { x: -lp.u.x, y: -lp.u.y };
  const right = { x: up.y, y: -up.x };
  const c = lp.center;
  const corner = (ku: number, kr: number): LonLat =>
    frame.toLonLat({
      x: c.x + up.x * ku * (H / 2) + right.x * kr * (W / 2),
      y: c.y + up.y * ku * (H / 2) + right.y * kr * (W / 2),
    });
  const halfCut = (o.walk.bandFraction * o.B) / 2;
  const cut = (k: { point: Vec; normal: Vec } | null, s: number): StripCut | null =>
    k && {
      point: frame.toLonLat(k.point),
      segment: [
        frame.toLonLat({
          x: k.point.x + k.normal.x * halfCut,
          y: k.point.y + k.normal.y * halfCut,
        }),
        frame.toLonLat({
          x: k.point.x - k.normal.x * halfCut,
          y: k.point.y - k.normal.y * halfCut,
        }),
      ],
      distanceM: o.offsetM + (s - runStartS),
    };
  return {
    pageNumber: 0,
    stripIndex: 0,
    indexInStrip: 0,
    previousPage: null,
    nextPage: null,
    center: frame.toLonLat(c),
    mapBearingDeg: azimuthOf(frame, c, up),
    chordAzimuthDeg: azimuthOf(frame, c, lp.u),
    corners: [corner(1, -1), corner(1, 1), corner(-1, 1), corner(-1, -1)],
    frameWidthM: W,
    frameHeightM: H,
    startDistanceM: o.offsetM + (lp.s0 - runStartS),
    endDistanceM: o.offsetM + (lp.s1 - runStartS),
    startCut: cut(lp.startCut, lp.s0),
    endCut: cut(lp.endCut, lp.s1),
    overlapStartM: lp.startOverlap,
    overlapEndM: lp.endOverlap,
    warnings: lp.warnings,
  };
}
