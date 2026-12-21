// SPDX-License-Identifier: AGPL-3.0-or-later
// The connectivity checker: what is wrong or doubtful about the network, in
// the order it is worth fixing. Findings are structured data, not sentences;
// the screens turn them into plain words in the user's language.
//
// Rules drawn from the two spikes (design doc sections 11 and 12):
// - A mark (valve or structure) on a pipe end stops it being called "loose", but never hides a near miss:
//   a pipe of another piece a few metres beyond a valve is exactly the gap a shut-off trace needs to know about.
//   The one exception is a sewer or storm end with only a structure on it, which is a normal end (spike data).
// - A pipe end with another pipe a few metres away is a gap.
// - Without a mark at the end the same free end is "loose".
// - Sorted by impact: how many metres of pipe a fix joins to a bigger piece.
import { Grid } from './grid.js';
import { nearestOnPolyline } from './geometry.js';
import type { BuildInput, Network } from './types.js';

export interface CheckOptions {
  /** Metres. A free end with another pipe this close is a near miss, otherwise a loose end. Default 10. */
  gapRange?: number;
  /** Metres. In sewer and storm, a separate piece is only reported when this close to another. Default 20. */
  islandRange?: number;
  /** Finding keys the user has dismissed ("this dead end is real"). They are left out. */
  dismissed?: readonly string[];
}

export type Finding =
  | {
      kind: 'nearMiss';
      key: string;
      pipeId: string;
      end: 0 | 1;
      x: number;
      y: number;
      otherPipeId: string;
      /** Metres from the pipe end to the other pipe. */
      distance: number;
      /** Metres along the other pipe to the closest spot. */
      position: number;
      /** Metres of pipe a fix joins to a larger piece. Zero when both ends are already one piece. */
      impact: number;
    }
  | { kind: 'looseEnd'; key: string; pipeId: string; end: 0 | 1; x: number; y: number; impact: number }
  | {
      kind: 'floatingValve';
      key: string;
      valveId: string;
      x: number;
      y: number;
      nearestPipeId: string | null;
      distance: number | null;
      impact: number;
    }
  | {
      kind: 'island';
      key: string;
      pipeIds: string[];
      length: number;
      /** Metres to the nearest other piece, when one is within range. */
      nearestDistance: number | null;
      impact: number;
    }
  | { kind: 'ambiguousValve'; key: string; valveId: string; x: number; y: number; impact: number }
  /** A link that could not be applied: its pipe is gone, or the place it was made at has moved. */
  | { kind: 'staleLink'; key: string; linkIndex: number; pipeId: string; reason: 'pipeGone' | 'moved'; impact: number }
  | { kind: 'touchingNotJoined'; key: string; pipeId: string; otherPipeId: string; x: number; y: number; impact: number }
  | { kind: 'ignoredPipe'; key: string; pipeId: string; impact: number }
  /** A customer with no pipe within reach: no trace counts it. Added by `runCheck`, which knows the customers. */
  | { kind: 'customerNoPipe'; key: string; customerId: string; impact: number };

export interface CheckSummary {
  pipes: number;
  /**
   * Share of pipes (by length) in the largest connected piece, 0 to 100. Null for sewer and storm, where
   * many separate systems are normal and the number would only mislead.
   */
  connectedPercent: number | null;
  /** Joins stored as links rather than found in the data. Shown so a patched network is never mistaken for a clean one. */
  linksApplied: number;
  counts: Record<Finding['kind'], number>;
}

export interface CheckResult {
  summary: CheckSummary;
  /** Highest impact first, then a stable order. */
  findings: Finding[];
}

const KIND_ORDER: Finding['kind'][] = ['staleLink', 'floatingValve', 'ambiguousValve', 'nearMiss', 'island', 'touchingNotJoined', 'looseEnd', 'ignoredPipe', 'customerNoPipe'];

export function checkNetwork(net: Network, input: BuildInput, options: CheckOptions = {}): CheckResult {
  const gapRange = options.gapRange ?? 10;
  const islandRange = options.islandRange ?? 20;
  const dismissed = new Set(options.dismissed ?? []);
  const tol = net.tolerance;
  const reach = Math.max(gapRange, islandRange);
  const sourceById = new Map(input.pipes.map((q) => [q.id, q.points] as const));
  const pipes = net.pipes.map((p) => sourceById.get(p.id) ?? []);
  const valveById = new Map((input.valves ?? []).map((v) => [v.id, v] as const));
  // Geometry lookups: pipes by place, plus the points that make an end a real end.
  const grid = new Grid(25);
  pipes.forEach((pts, i) => {
    for (let s = 1; s < pts.length; s += 1) {
      const a = pts[s - 1]!;
      const b = pts[s]!;
      grid.addBox(i, Math.min(a.x, b.x) - reach, Math.min(a.y, b.y) - reach, Math.max(a.x, b.x) + reach, Math.max(a.y, b.y) + reach);
    }
  });
  const marks = [...(input.structures ?? []), ...(input.valves ?? [])];
  const markGrid = new Grid(25);
  marks.forEach((m, k) => markGrid.addPoint(k, m.x, m.y));
  const markKinds = [...(input.structures ?? []).map(() => 'structure' as const), ...(input.valves ?? []).map(() => 'valve' as const)];
  const marksAt = (x: number, y: number): { structure: boolean; valve: boolean } => {
    const out = { structure: false, valve: false };
    for (const k of markGrid.near(x, y, tol)) {
      if (Math.hypot((marks[k] as { x: number }).x - x, (marks[k] as { y: number }).y - y) <= tol) out[markKinds[k] as 'structure' | 'valve'] = true;
    }
    return out;
  };

  // Size of each connected piece, in metres of pipe.
  const compLength = new Map<number, number>();
  net.pipes.forEach((p, i) => {
    const c = net.pipeComponent[i] as number;
    compLength.set(c, (compLength.get(c) ?? 0) + p.length);
  });
  const totalLength = [...compLength.values()].reduce((a, b) => a + b, 0);
  let largest = -1;
  let largestLen = -1;
  for (const [c, len] of compLength) {
    if (len > largestLen) {
      largest = c;
      largestLen = len;
    }
  }

  const landedFrom = new Set(net.landings.map((l) => 2 * l.pipeIndex + l.end));
  const findings: Finding[] = [];
  const compNearest = new Map<number, number>(); // best distance from a free end to a different piece

  // ---- free pipe ends -----------------------------------------------------
  net.pipes.forEach((p, i) => {
    const pts = pipes[i] as { x: number; y: number }[];
    if (pts.length < 2) return;
    for (const end of [0, 1] as const) {
      const k = 2 * i + end;
      const junction = net.junctionOfEnd[k] as number;
      if ((net.junctionEnds[junction] as number[]).length > 1 || landedFrom.has(k)) continue;
      const pt = end === 0 ? (pts[0] as { x: number; y: number }) : (pts[pts.length - 1] as { x: number; y: number });
      // Nearest other pipe overall, and nearest in a different connected piece.
      let best: { j: number; distance: number; position: number } | null = null;
      let bestOther: number | null = null;
      let bestOtherPiece: { j: number; distance: number; position: number } | null = null;
      for (const j of grid.near(pt.x, pt.y, reach)) {
        if (j === i) continue;
        const n = nearestOnPolyline(pipes[j] as { x: number; y: number }[], pt.x, pt.y);
        if (n.distance > reach) continue;
        if (n.distance <= gapRange && (!best || n.distance < best.distance)) best = { j, distance: n.distance, position: n.position };
        if (net.pipeComponent[j] !== net.pipeComponent[i] && (bestOther === null || n.distance < bestOther)) bestOther = n.distance;
        if (n.distance <= gapRange && net.pipeComponent[j] !== net.pipeComponent[i] && (!bestOtherPiece || n.distance < bestOtherPiece.distance)) {
          bestOtherPiece = { j, distance: n.distance, position: n.position };
        }
      }
      if (bestOther !== null) {
        const c = net.pipeComponent[i] as number;
        compNearest.set(c, Math.min(compNearest.get(c) ?? Infinity, bestOther));
      }
      const mark = marksAt(pt.x, pt.y);
      const marked = mark.structure || mark.valve;
      // A sewer or storm end with only a structure on it is a normal end, whatever is near.
      if (marked && net.kind === 'gravity' && !mark.valve) continue;
      const key = `end:${p.id}:${end}`;
      if (dismissed.has(key)) continue;
      // A mark hides "loose", not a gap: with a mark only a pipe of another piece counts.
      const target = marked ? bestOtherPiece : best;
      if (marked && !target) continue;
      if (target) {
        best = target;
        const other = net.pipes[best.j];
        const ca = net.pipeComponent[i] as number;
        const cb = net.pipeComponent[best.j] as number;
        const impact = ca === cb ? 0 : Math.min(compLength.get(ca) ?? 0, compLength.get(cb) ?? 0);
        findings.push({
          kind: 'nearMiss', key, pipeId: p.id, end, x: pt.x, y: pt.y,
          otherPipeId: (other as { id: string }).id, distance: best.distance, position: best.position, impact,
        });
      } else {
        findings.push({ kind: 'looseEnd', key, pipeId: p.id, end, x: pt.x, y: pt.y, impact: 0 });
      }
    }
  });

  // ---- valves that are not on a pipe --------------------------------------
  for (const id of net.report.unsnappedValves) {
    const key = `valve:${id}`;
    if (dismissed.has(key)) continue;
    const v = valveById.get(id);
    if (!v) continue;
    let near: { id: string; distance: number } | null = null;
    for (const j of grid.near(v.x, v.y, gapRange)) {
      const n = nearestOnPolyline(pipes[j] as { x: number; y: number }[], v.x, v.y);
      if (n.distance <= gapRange && (!near || n.distance < near.distance)) near = { id: (net.pipes[j] as { id: string }).id, distance: n.distance };
    }
    findings.push({ kind: 'floatingValve', key, valveId: id, x: v.x, y: v.y, nearestPipeId: near?.id ?? null, distance: near?.distance ?? null, impact: 0 });
  }

  // ---- valves where the pipe they close is a guess ---------------------------
  for (const id of net.report.ambiguousValves) {
    const key = `ambiguous:${id}`;
    const v = valveById.get(id);
    if (!v || dismissed.has(key)) continue;
    // Impact: the metres of pipe on the two sides of the valve, which are what a wrong guess would mislabel.
    const node = net.valves[net.valveIndex.get(id) ?? -1];
    let impact = 0;
    if (node?.snapped) {
      const pipe = net.pipes[node.snapped.pipeIndex];
      const k = pipe ? pipe.cutValves.findIndex((list) => list.includes(id)) : -1;
      if (pipe && k >= 0) {
        const segs = new Set([net.pieceSegment[pipe.firstPiece + k] as number, net.pieceSegment[pipe.firstPiece + k + 1] as number]);
        for (const sg of segs) impact += net.segments[sg]?.length ?? 0;
      }
    }
    findings.push({ kind: 'ambiguousValve', key, valveId: id, x: v.x, y: v.y, impact });
  }

  // ---- links that no longer fit -------------------------------------------
  const links = input.links ?? [];
  for (const st of net.report.staleLinks) {
    const link = links[st.index];
    if (!link) continue;
    const key = `link:${link.id ?? st.index}`;
    if (dismissed.has(key)) continue;
    const i = net.pipeIndex.get(link.from.pipeId);
    const impact = i === undefined ? 0 : (compLength.get(net.pipeComponent[i] as number) ?? 0);
    findings.push({ kind: 'staleLink', key, linkIndex: st.index, pipeId: link.from.pipeId, reason: st.reason, impact });
  }

  // ---- separate pieces ------------------------------------------------------
  const byComp = new Map<number, string[]>();
  net.pipes.forEach((p, i) => {
    const c = net.pipeComponent[i] as number;
    (byComp.get(c) ?? byComp.set(c, []).get(c)!).push(p.id);
  });
  for (const [c, ids] of byComp) {
    if (c === largest) continue;
    const nearest = compNearest.get(c) ?? null;
    // Storm and sewer networks are many small systems on purpose; only a piece close to another is worth a look.
    if (net.kind === 'gravity' && (nearest === null || nearest > islandRange)) continue;
    const key = `island:${(ids as string[]).slice().sort()[0]}`;
    if (dismissed.has(key)) continue;
    const length = compLength.get(c) ?? 0;
    findings.push({ kind: 'island', key, pipeIds: ids, length, nearestDistance: nearest, impact: length });
  }

  // ---- side touches the rules did not join ---------------------------------
  for (const t of net.report.sideTouchesSkipped) {
    const key = `touch:${t.pipeId}:${t.otherPipeId}`;
    if (!dismissed.has(key)) findings.push({ kind: 'touchingNotJoined', key, pipeId: t.pipeId, otherPipeId: t.otherPipeId, x: t.x, y: t.y, impact: 0 });
  }
  for (const id of net.report.ignoredPipes) {
    const key = `pipe:${id}`;
    if (!dismissed.has(key)) findings.push({ kind: 'ignoredPipe', key, pipeId: id, impact: 0 });
  }

  findings.sort((a, b) => b.impact - a.impact || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const counts: Record<Finding['kind'], number> = { nearMiss: 0, looseEnd: 0, floatingValve: 0, ambiguousValve: 0, staleLink: 0, island: 0, touchingNotJoined: 0, ignoredPipe: 0, customerNoPipe: 0 };
  for (const f of findings) counts[f.kind] += 1;
  return {
    summary: {
      pipes: net.pipes.length,
      connectedPercent: net.kind === 'gravity' ? null : totalLength > 0 ? (100 * largestLen) / totalLength : 100,
      linksApplied: net.report.linksApplied,
      counts,
    },
    findings,
  };
}
