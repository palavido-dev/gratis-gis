// SPDX-License-Identifier: AGPL-3.0-or-later
// From GeoJSON-like features in longitude and latitude to a built network, with
// everything needed to answer in longitude and latitude again. This is the one
// place that knows about map coordinates; build.ts and the traces stay planar.
import { buildNetwork } from './build.js';
import { polylineLength } from './geometry.js';
import { buildLocator } from './locate.js';
import type { Locator } from './locate.js';
import { utmProjectionFor } from './project.js';
import type { Projection } from './project.js';
import type { BuildInput, Link, Network, NetworkKind, PipeInput, Pt, StructureInput, ValveInput } from './types.js';

export interface GeoFeature {
  id: string;
  geometry: unknown;
  properties?: Record<string, unknown> | null;
}

export interface LonLat {
  lon: number;
  lat: number;
}

/** A stored join, anchored by where it was made on the map. */
export interface GeoLink {
  id: string;
  from: { pipeId: string; end: 0 | 1; at: LonLat };
  to: ({ pipeId: string; end: 0 | 1 } | { pipeId: string; position: number }) & { at: LonLat };
}

export interface PrepareConfig {
  kind: NetworkKind;
  /** Metres. Default 0.5. */
  tolerance?: number;
  /** A valve field whose value says it is shut in normal operation. */
  valveClosedField?: string | undefined;
  /** A pipe field whose value says the line is drawn against the flow. */
  reversedField?: string | undefined;
  links?: readonly GeoLink[];
  /** Pipe fields to keep for later (an export), by name. Nothing else is read from a pipe's properties. */
  pipeAttributes?: readonly string[];
  /** A customer field that names it to the people reading a trace (an account, an address). */
  customerLabelField?: string | undefined;
  /** Numeric customer fields a trace adds up for the customers it affects (use, demand, units). */
  customerSumFields?: readonly string[];
  /** Metres. How far a customer may be from the pipe it is attached to. Default 50. */
  customerReach?: number;
}

/** A customer attached to the nearest pipe. */
export interface AttachedCustomer extends LonLat {
  id: string;
  pipeId: string;
  /** Metres along that pipe. */
  position: number;
  label?: string;
  /** The numeric fields asked for, by name. */
  values: Record<string, number>;
}

/** Who loses service in an answer. `list` is capped; `count` and `sums` cover everyone. */
export interface CustomersAffected {
  count: number;
  list: { id: string; pipeId: string; label?: string; lon: number; lat: number }[];
  truncated: boolean;
  /** Customers in the layer that no trace can count because no pipe is near them. */
  uncounted: number;
  /** Each requested numeric field added up over the affected customers. */
  sums: Record<string, number>;
}

export interface CustomerIndex {
  total: number;
  /** Customers with no pipe within reach. The checker reports them; no trace counts them. */
  unattached: { id: string; lon: number; lat: number }[];
  /** Customers on the given stretches of pipe. */
  affected(ranges: readonly { pipeId: string; from: number; to: number }[], listCap?: number): CustomersAffected;
}

export interface Prepared {
  net: Network;
  input: BuildInput;
  projection: Projection;
  /** Nearest pipe to a spot, within `reachMetres`. */
  locate(lon: number, lat: number, reachMetres: number): ReturnType<Locator>;
  /** Pipe geometry in planar metres, by pipe id. */
  pipePoints(pipeId: string): readonly Pt[] | undefined;
  toLonLat(p: Pt): LonLat;
  /** The pipe fields named in `pipeAttributes`, by pipe id (a multi-part line's parts share them). */
  pipeAttrs(pipeId: string): Readonly<Record<string, unknown>> | undefined;
  valvePosition(valveId: string): LonLat | undefined;
  /** Features that could not be used, with the layer they came from. */
  skipped: { pipes: number; valves: number; structures: number; customers?: number };
  /** Null when the network has no customers layer. */
  customers: CustomerIndex | null;
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'closed', 'shut', 'off', 'normally closed', 'nc']);

function truthy(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return TRUE_WORDS.has(v.trim().toLowerCase());
  return false;
}

function coordPair(c: unknown): [number, number] | null {
  if (!Array.isArray(c) || c.length < 2) return null;
  const lon = Number(c[0]);
  const lat = Number(c[1]);
  return Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lon, lat] : null;
}

function lineParts(geometry: unknown): [number, number][][] {
  const g = geometry as { type?: string; coordinates?: unknown } | null;
  if (!g || !Array.isArray(g.coordinates)) return [];
  const toLine = (c: unknown): [number, number][] =>
    Array.isArray(c) ? c.map(coordPair).filter((p): p is [number, number] => p !== null) : [];
  if (g.type === 'LineString') return [toLine(g.coordinates)];
  if (g.type === 'MultiLineString') return (g.coordinates as unknown[]).map(toLine);
  return [];
}

function pointOf(geometry: unknown): [number, number] | null {
  const g = geometry as { type?: string; coordinates?: unknown } | null;
  if (!g) return null;
  if (g.type === 'Point') return coordPair(g.coordinates);
  if (g.type === 'MultiPoint' && Array.isArray(g.coordinates)) return coordPair(g.coordinates[0]);
  return null;
}

/** A pipe's id: the feature id, with `#n` after it for the second and later parts of a multi-part line. */
export function pipePartId(featureId: string, part: number): string {
  return part === 0 ? featureId : `${featureId}#${part}`;
}

export function prepare(
  config: PrepareConfig,
  pipeFeatures: readonly GeoFeature[],
  valveFeatures: readonly GeoFeature[] = [],
  structureFeatures: readonly StructureFeature[] = [],
  customerFeatures: readonly GeoFeature[] | null = null,
): Prepared {
  const pipeParts: { id: string; ll: [number, number][]; reversed: boolean }[] = [];
  const attrs = new Map<string, Record<string, unknown>>();
  let skippedPipes = 0;
  for (const f of pipeFeatures) {
    const parts = lineParts(f.geometry);
    if (parts.length === 0) skippedPipes += 1;
    const reversed = config.reversedField ? truthy(f.properties?.[config.reversedField]) : false;
    const kept: Record<string, unknown> = {};
    for (const name of config.pipeAttributes ?? []) {
      if (f.properties && name in f.properties) kept[name] = f.properties[name];
    }
    parts.forEach((ll, i) => {
      if (ll.length >= 2) {
        pipeParts.push({ id: pipePartId(f.id, i), ll, reversed });
        attrs.set(pipePartId(f.id, i), kept);
      } else skippedPipes += 1;
    });
  }
  const valvePts: { id: string; ll: [number, number]; closed: boolean }[] = [];
  let skippedValves = 0;
  for (const f of valveFeatures) {
    const ll = pointOf(f.geometry);
    if (!ll) skippedValves += 1;
    else valvePts.push({ id: f.id, ll, closed: config.valveClosedField ? truthy(f.properties?.[config.valveClosedField]) : false });
  }
  const structPts: { id: string; ll: [number, number] }[] = [];
  let skippedStructures = 0;
  for (const f of structureFeatures) {
    const ll = pointOf(f.geometry);
    if (!ll) skippedStructures += 1;
    else structPts.push({ id: f.id, ll });
  }

  const custPts: { id: string; ll: [number, number]; props: Record<string, unknown> | null | undefined }[] = [];
  let skippedCustomers = 0;
  for (const f of customerFeatures ?? []) {
    const ll = pointOf(f.geometry);
    if (!ll) skippedCustomers += 1;
    else custPts.push({ id: f.id, ll, props: f.properties });
  }

  // One projection for the whole network, from the middle of what was drawn. Customers do not move it.
  const sample = pipeParts.flatMap((p) => p.ll).concat(valvePts.map((v) => v.ll), structPts.map((s) => s.ll));
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of sample) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  const centerLon = sample.length > 0 ? (minLon + maxLon) / 2 : 0;
  const centerLat = sample.length > 0 ? (minLat + maxLat) / 2 : 0;
  const projection = utmProjectionFor(centerLon, centerLat);
  const proj = (ll: [number, number]): Pt => projection.forward(ll[0], ll[1]);

  const pipes: PipeInput[] = pipeParts.map((p) => ({
    id: p.id,
    points: p.ll.map(proj),
    ...(p.reversed ? { reversed: true } : {}),
  }));
  const valves: ValveInput[] = valvePts.map((v) => ({ id: v.id, ...proj(v.ll), ...(v.closed ? { closed: true } : {}) }));
  const structures: StructureInput[] = structPts.map((s) => ({ id: s.id, ...proj(s.ll) }));
  const at = (l: LonLat): Pt => projection.forward(l.lon, l.lat);
  const links: Link[] = (config.links ?? []).map((l) => ({
    id: l.id,
    from: { pipeId: l.from.pipeId, end: l.from.end, at: at(l.from.at) },
    to: 'end' in l.to ? { pipeId: l.to.pipeId, end: l.to.end, at: at(l.to.at) } : { pipeId: l.to.pipeId, position: l.to.position, at: at(l.to.at) },
  }));

  const input: BuildInput = { kind: config.kind, pipes, valves, structures, links };
  const net = buildNetwork(input, config.tolerance !== undefined ? { tolerance: config.tolerance } : {});
  const locator = buildLocator(pipes);
  const customers = customerFeatures === null ? null : indexCustomers(custPts, config, projection, locator);
  const byId = new Map(pipes.map((p) => [p.id, p.points] as const));
  const valveById = new Map(valvePts.map((v) => [v.id, v.ll] as const));
  return {
    net,
    input,
    projection,
    locate: (lon, lat, reach) => {
      const p = projection.forward(lon, lat);
      return locator(p.x, p.y, reach);
    },
    pipePoints: (id) => byId.get(id),
    toLonLat: (p) => projection.inverse(p.x, p.y),
    pipeAttrs: (id) => attrs.get(id),
    valvePosition: (id) => {
      const ll = valveById.get(id);
      return ll ? { lon: ll[0], lat: ll[1] } : undefined;
    },
    skipped: {
      pipes: skippedPipes,
      valves: skippedValves,
      structures: skippedStructures,
      ...(customerFeatures !== null ? { customers: skippedCustomers } : {}),
    },
    customers,
  };
}

export type StructureFeature = GeoFeature;

const DEFAULT_CUSTOMER_REACH = 50;

function numberOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Attach each customer to the nearest pipe within reach, and answer "who is on these stretches". */
function indexCustomers(
  pts: readonly { id: string; ll: [number, number]; props: Record<string, unknown> | null | undefined }[],
  config: PrepareConfig,
  projection: Projection,
  locator: Locator,
): CustomerIndex {
  const reach = config.customerReach ?? DEFAULT_CUSTOMER_REACH;
  const sumFields = config.customerSumFields ?? [];
  const byPipe = new Map<string, AttachedCustomer[]>();
  const unattached: { id: string; lon: number; lat: number }[] = [];
  for (const c of pts) {
    const p = projection.forward(c.ll[0], c.ll[1]);
    const hit = locator(p.x, p.y, reach);
    if (!hit) {
      unattached.push({ id: c.id, lon: c.ll[0], lat: c.ll[1] });
      continue;
    }
    const values: Record<string, number> = {};
    for (const name of sumFields) {
      const n = numberOf(c.props?.[name]);
      if (n !== null) values[name] = n;
    }
    const labelRaw = config.customerLabelField ? c.props?.[config.customerLabelField] : undefined;
    const label = (typeof labelRaw === 'string' && labelRaw.trim() !== '') || typeof labelRaw === 'number' ? String(labelRaw).trim().slice(0, 80) : undefined;
    const row: AttachedCustomer = { id: c.id, pipeId: hit.pipeId, position: hit.position, lon: c.ll[0], lat: c.ll[1], values, ...(label !== undefined ? { label } : {}) };
    const list = byPipe.get(hit.pipeId);
    if (list) list.push(row);
    else byPipe.set(hit.pipeId, [row]);
  }
  return {
    total: pts.length,
    unattached,
    affected(ranges, listCap = 500) {
      const seen = new Set<string>();
      const sums: Record<string, number> = {};
      for (const name of sumFields) sums[name] = 0;
      const list: CustomersAffected['list'] = [];
      let count = 0;
      for (const r of ranges) {
        for (const c of byPipe.get(r.pipeId) ?? []) {
          // A hair of slack so a customer exactly at a valve is counted on the side the trace is on.
          if (c.position < r.from - 1e-6 || c.position > r.to + 1e-6 || seen.has(c.id)) continue;
          seen.add(c.id);
          count += 1;
          for (const [name, n] of Object.entries(c.values)) sums[name] = (sums[name] ?? 0) + n;
          if (list.length < listCap) list.push({ id: c.id, pipeId: c.pipeId, lon: c.lon, lat: c.lat, ...(c.label !== undefined ? { label: c.label } : {}) });
        }
      }
      return { count, list, truncated: count > list.length, uncounted: unattached.length, sums };
    },
  };
}

/** Metres of drawn pipe, for summaries that want a total without a trace. */
export function totalPipeLength(p: Prepared): number {
  return p.input.pipes.reduce((sum, pipe) => sum + polylineLength(pipe.points), 0);
}
