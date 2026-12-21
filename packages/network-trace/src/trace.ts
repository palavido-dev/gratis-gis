// SPDX-License-Identifier: AGPL-3.0-or-later
// The answers a screen or an API needs, in longitude and latitude: which pipes,
// which valves, where, and a GeoJSON highlight to draw.
import { checkNetwork } from './check.js';
import type { CheckOptions, CheckResult, Finding } from './check.js';
import { connected, downstream, upstream } from './flow.js';
import type { PipeRange } from './flow.js';
import { slicePolyline } from './geometry.js';
import { isolate } from './isolate.js';
import type { IsolationWarning } from './isolate.js';
import type { CustomersAffected, LonLat, Prepared } from './prepare.js';

export type TraceKind = 'isolate' | 'connected' | 'upstream' | 'downstream';

export interface TraceRequest {
  kind: TraceKind;
  /** A pipe and where along it, or a spot on the map to snap to the nearest pipe. */
  at: { pipeId: string; position?: number } | { point: LonLat };
  /** Valves that will not turn (isolate only). */
  brokenValves?: readonly string[];
  /** Metres. How far from a clicked point a pipe may be. Default 15. */
  reach?: number;
  /** How many customers to list (the count and sums always cover everyone). Default 500. */
  customerListCap?: number;
}

export interface ValveOut extends LonLat {
  id: string;
}

export interface TraceResult {
  kind: TraceKind;
  start: { pipeId: string; position: number } & LonLat;
  /** Pipes with any length in the answer. */
  pipeIds: string[];
  /** Metres of pipe in the answer. */
  lengthMetres: number;
  valvesToClose: ValveOut[];
  alreadyClosed: ValveOut[];
  widenedAcross: ValveOut[];
  /** Stub-out valves: nothing beyond them, so nothing to close. */
  endOfLine: ValveOut[];
  warnings: (IsolationWarning & Partial<LonLat>)[];
  /** Who is on these stretches of pipe. Absent when the network has no customers layer. */
  customers?: CustomersAffected;
  /** The stretches of pipe in the answer, as LineStrings. */
  highlight: { type: 'FeatureCollection'; features: HighlightFeature[] };
}

export interface HighlightFeature {
  type: 'Feature';
  properties: { pipeId: string };
  geometry: { type: 'LineString'; coordinates: [number, number][] };
}

export type TraceOutcome =
  | { ok: true; result: TraceResult }
  | { ok: false; reason: 'pipeNotFound' | 'noPipeNearby' | 'waterHasNoDirection' };

const DEFAULT_REACH = 15;

export function runTrace(p: Prepared, req: TraceRequest): TraceOutcome {
  let pipeId: string;
  let position: number | undefined;
  if ('point' in req.at) {
    const hit = p.locate(req.at.point.lon, req.at.point.lat, req.reach ?? DEFAULT_REACH);
    if (!hit) return { ok: false, reason: 'noPipeNearby' };
    pipeId = hit.pipeId;
    position = hit.position;
  } else {
    pipeId = req.at.pipeId;
    position = req.at.position;
  }
  const idx = p.net.pipeIndex.get(pipeId);
  const node = idx === undefined ? undefined : p.net.pipes[idx];
  if (!node) return { ok: false, reason: 'pipeNotFound' };
  const pos = Math.min(Math.max(position ?? node.length / 2, 0), node.length);
  const startLl = lonLatAlong(p, pipeId, pos);

  const valveOut = (ids: readonly string[]): ValveOut[] =>
    ids.flatMap((id) => {
      const ll = p.valvePosition(id);
      return ll ? [{ id, ...ll }] : [];
    });
  let ranges: PipeRange[];
  let pipeIds: string[];
  let length: number;
  let toClose: string[] = [];
  let already: string[] = [];
  let widened: string[] = [];
  let endOfLine: string[] = [];
  let warnings: IsolationWarning[] = [];

  if (req.kind === 'isolate') {
    const r = isolate(p.net, { pipeId, position: pos }, { inoperableValves: req.brokenValves ?? [] });
    if (!r) return { ok: false, reason: 'pipeNotFound' };
    ranges = r.ranges;
    pipeIds = r.pipeIds;
    length = r.length;
    toClose = r.valvesToClose;
    already = r.alreadyClosed;
    widened = r.widenedAcross;
    endOfLine = r.endOfLine;
    warnings = r.warnings;
  } else if (req.kind === 'connected') {
    const ids = connected(p.net, pipeId);
    if (!ids) return { ok: false, reason: 'pipeNotFound' };
    pipeIds = ids;
    ranges = ids.map((id) => ({ pipeId: id, from: 0, to: (p.net.pipes[p.net.pipeIndex.get(id) as number] as { length: number }).length }));
    length = ranges.reduce((s, r) => s + (r.to - r.from), 0);
  } else {
    const t = (req.kind === 'downstream' ? downstream : upstream)(p.net, { pipeId, position: pos });
    if (!t) return { ok: false, reason: p.net.kind === 'water' ? 'waterHasNoDirection' : 'pipeNotFound' };
    ranges = t.pipes;
    pipeIds = t.pipes.map((r) => r.pipeId);
    length = t.length;
  }

  const features: HighlightFeature[] = [];
  for (const r of ranges) {
    const pts = p.pipePoints(r.pipeId);
    if (!pts) continue;
    const cut = slicePolyline(pts, r.from, r.to);
    if (cut.length < 2) continue;
    features.push({
      type: 'Feature',
      properties: { pipeId: r.pipeId },
      geometry: { type: 'LineString', coordinates: cut.map((pt) => { const ll = p.toLonLat(pt); return [ll.lon, ll.lat] as [number, number]; }) },
    });
  }
  return {
    ok: true,
    result: {
      kind: req.kind,
      start: { pipeId, position: pos, ...startLl },
      pipeIds,
      lengthMetres: length,
      valvesToClose: valveOut(toClose),
      alreadyClosed: valveOut(already),
      widenedAcross: valveOut(widened),
      endOfLine: valveOut(endOfLine),
      warnings: warnings.map((w) => ({ ...w, ...(p.valvePosition(w.valveId) ?? {}) })),
      ...(p.customers ? { customers: p.customers.affected(ranges, req.customerListCap) } : {}),
      highlight: { type: 'FeatureCollection', features },
    },
  };
}

function lonLatAlong(p: Prepared, pipeId: string, position: number): LonLat {
  const pts = p.pipePoints(pipeId) ?? [];
  const cut = slicePolyline(pts, 0, position);
  const last = cut[cut.length - 1] ?? pts[0];
  return last ? p.toLonLat(last) : { lon: 0, lat: 0 };
}

export type FindingOut = Finding & Partial<LonLat>;

export interface CheckOut {
  summary: CheckResult['summary'];
  findings: FindingOut[];
}

/** The connectivity checker, with a map position on every finding that has one. */
export function runCheck(p: Prepared, options: CheckOptions = {}): CheckOut {
  const r = checkNetwork(p.net, p.input, options);
  // Customers with no pipe nearby are not on the network, so the connectivity rules never see them.
  const dismissed = new Set(options.dismissed ?? []);
  const allLost: FindingOut[] = (p.customers?.unattached ?? [])
    .map((c): FindingOut => ({ kind: 'customerNoPipe', key: `customerNoPipe:${c.id}`, customerId: c.id, impact: 0, lon: c.lon, lat: c.lat }))
    .filter((f) => !dismissed.has(f.key));
  // The list stays short on a layer with thousands of strays; the count says how many there are.
  const lost = allLost.slice(0, 200);
  const counts = { ...r.summary.counts, customerNoPipe: allLost.length };
  return {
    summary: { ...r.summary, counts },
    findings: [...r.findings.map((f): FindingOut => {
      if ('x' in f && 'y' in f) {
        const { x, y, ...rest } = f;
        return { ...rest, ...p.toLonLat({ x, y }) } as FindingOut;
      }
      if (f.kind === 'island') {
        const pts = p.pipePoints(f.pipeIds[0] as string);
        return pts && pts[0] ? { ...f, ...p.toLonLat(pts[0]) } : f;
      }
      if (f.kind === 'ignoredPipe' || f.kind === 'staleLink') {
        const pts = p.pipePoints(f.pipeId);
        return pts && pts[0] ? { ...f, ...p.toLonLat(pts[0]) } : f;
      }
      return f;
    }), ...lost],
  };
}
