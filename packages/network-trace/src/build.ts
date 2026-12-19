// SPDX-License-Identifier: AGPL-3.0-or-later
// Turns pipes, valves and structures into a segment graph: the network cut
// at every valve, with the pieces that stay connected grouped into segments.
// A shut-off trace then needs only the small graph of segments and valves.
//
// The connectivity rules are the ones in docs/design/utility-network-tracing.md
// section 3. Nothing here is configurable beyond the snapping tolerance.
import { Grid, UnionFind } from './grid.js';
import { nearestOnPolyline, polylineLength } from './geometry.js';
import type {
  PipeInput,
  BuildInput,
  BuildOptions,
  Boundary,
  Landing,
  Network,
  PipeNode,
  Segment,
  SkippedSideTouch,
  ValveNode,
} from './types.js';

const DEFAULT_TOLERANCE = 0.5;
const GRID_CELL = 25;

export function buildNetwork(input: BuildInput, options: BuildOptions = {}): Network {
  const tol = options.tolerance ?? DEFAULT_TOLERANCE;
  if (!(tol > 0)) throw new Error('tolerance must be greater than zero');

  // ---- pipes: drop what cannot be a pipe ---------------------------------
  const ignoredPipes: string[] = [];
  const usable = input.pipes.filter((p) => {
    const ok = p.points.length >= 2 && polylineLength(p.points) > 0;
    if (!ok) ignoredPipes.push(p.id);
    return ok;
  });
  const lengths = usable.map((p) => polylineLength(p.points));
  const pipeIndex = new Map<string, number>();
  usable.forEach((p, i) => pipeIndex.set(p.id, i));

  const pipeAt = (i: number): PipeInput => {
    const p = usable[i];
    if (!p) throw new Error(`no pipe at index ${i}`);
    return p;
  };
  const pipeGrid = new Grid(GRID_CELL);
  usable.forEach((p, i) => {
    for (let s = 1; s < p.points.length; s += 1) {
      const a = p.points[s - 1]!;
      const b = p.points[s]!;
      pipeGrid.addBox(i, Math.min(a.x, b.x) - tol, Math.min(a.y, b.y) - tol, Math.max(a.x, b.x) + tol, Math.max(a.y, b.y) + tol);
    }
  });

  // ---- valves: snap each to the pipe it sits on --------------------------
  const valveInputs = input.valves ?? [];
  const valveNodes: ValveNode[] = [];
  const valveIndex = new Map<string, number>();
  const unsnapped: string[] = [];
  const ambiguousValves: string[] = [];
  const cutsByPipe = new Map<number, { pos: number; valveId: string }[]>();
  for (const v of valveInputs) {
    const hint = v.pipeHint !== undefined ? pipeIndex.get(v.pipeHint) : undefined;
    // Every pipe within the tolerance competes. The answer must not depend on the order the pipes
    // arrive in or on rounding, so the order of preference is fixed and ends in the pipe id:
    //   1. the pipe the record names, if it is within the tolerance;
    //   2. a pipe that ENDS here (the end rule is rounding-proof and leaves a through main whole);
    //   3. the nearest, compared to the centimetre;
    //   4. the pipe id (never the feature order, which can change after an unrelated edit).
    const candidates: { pipe: number; id: string; distance: number; position: number; endsHere: boolean }[] = [];
    for (const cand of pipeGrid.near(v.x, v.y, tol)) {
      const pipe = pipeAt(cand);
      const n = nearestOnPolyline(pipe.points, v.x, v.y);
      if (n.distance > tol) continue;
      const endsHere = n.position <= tol || n.position >= lengths[cand]! - tol;
      candidates.push({ pipe: cand, id: pipe.id, distance: n.distance, position: n.position, endsHere });
    }
    candidates.sort((p, q) => {
      if ((p.pipe === hint) !== (q.pipe === hint)) return p.pipe === hint ? -1 : 1;
      if (p.endsHere !== q.endsHere) return p.endsHere ? -1 : 1;
      const dp = Math.round(p.distance * 100);
      const dq = Math.round(q.distance * 100);
      if (dp !== dq) return dp - dq;
      return p.id < q.id ? -1 : p.id > q.id ? 1 : 0;
    });
    const best = candidates[0] ?? null;
    // Two pipes meeting end to end: either choice cuts the same place. Anything else the data cannot settle.
    const settled = hint !== undefined && candidates.some((c) => c.pipe === hint);
    const ambiguous = !settled && candidates.length >= 2 && !(candidates.length === 2 && candidates.every((c) => c.endsHere));
    valveIndex.set(v.id, valveNodes.length);
    if (best === null) {
      unsnapped.push(v.id);
      valveNodes.push({ id: v.id, closed: v.closed === true, ambiguous: false, snapped: null });
      continue;
    }
    if (ambiguous) ambiguousValves.push(v.id);
    valveNodes.push({
      id: v.id,
      closed: v.closed === true,
      ambiguous,
      snapped: { pipeIndex: best.pipe, position: best.position, distance: best.distance },
    });
    const list = cutsByPipe.get(best.pipe) ?? [];
    list.push({ pos: best.position, valveId: v.id });
    cutsByPipe.set(best.pipe, list);
  }

  // ---- cut each pipe at its valves; stacked valves share one cut ---------
  const pipeNodes: PipeNode[] = [];
  let pieceCount = 0;
  usable.forEach((p, i) => {
    const raw = (cutsByPipe.get(i) ?? []).slice().sort((a, b) => a.pos - b.pos || (a.valveId < b.valveId ? -1 : a.valveId > b.valveId ? 1 : 0));
    const cutPositions: number[] = [];
    const cutValves: string[][] = [];
    for (const c of raw) {
      const last = cutPositions.length - 1;
      if (last >= 0 && c.pos - (cutPositions[last] as number) < tol) (cutValves[last] as string[]).push(c.valveId);
      else {
        cutPositions.push(c.pos);
        cutValves.push([c.valveId]);
      }
    }
    pipeNodes.push({ id: p.id, length: lengths[i] as number, cutPositions, cutValves, firstPiece: pieceCount });
    pieceCount += cutPositions.length + 1;
  });

  const piece = (pipe: number, k: number): number => (pipeNodes[pipe] as PipeNode).firstPiece + k;
  const endPiece = (pipe: number, end: 0 | 1): number =>
    end === 0 ? piece(pipe, 0) : piece(pipe, (pipeNodes[pipe] as PipeNode).cutPositions.length);
  /**
   * RULE: anything touching a pipe within the tolerance of either end belongs to that end's piece.
   * When a valve cuts the pipe there, that piece is the zero-length stub on the node side, so the
   * touch never bridges the cut. (A first version used the nearest side of the cut and joined the
   * wrong side through rounding.)
   */
  const pieceAt = (pipe: number, pos: number): number => {
    const node = pipeNodes[pipe] as PipeNode;
    if (pos <= tol) return piece(pipe, 0);
    if (pos >= node.length - tol) return piece(pipe, node.cutPositions.length);
    let k = 0;
    while (k < node.cutPositions.length && (node.cutPositions[k] as number) < pos) k += 1;
    return piece(pipe, k);
  };

  // ---- join pieces -------------------------------------------------------
  const uf = new UnionFind(pieceCount);
  const endGrid = new Grid(GRID_CELL);
  const ends: { x: number; y: number; pipe: number; end: 0 | 1 }[] = [];
  usable.forEach((p, i) => {
    const a = p.points[0]!;
    const b = p.points[p.points.length - 1]!;
    ends.push({ x: a.x, y: a.y, pipe: i, end: 0 });
    ends.push({ x: b.x, y: b.y, pipe: i, end: 1 });
  });
  ends.forEach((e, k) => endGrid.addPoint(k, e.x, e.y));

  const structGrid = new Grid(GRID_CELL);
  const structures = input.structures ?? [];
  structures.forEach((s, k) => structGrid.addPoint(k, s.x, s.y));
  const structureAt = (x: number, y: number): boolean =>
    structGrid.near(x, y, tol).some((k) => Math.hypot((structures[k] as { x: number }).x - x, (structures[k] as { y: number }).y - y) <= tol);

  const endJunction = new UnionFind(usable.length * 2);
  const pipeUf = new UnionFind(usable.length);
  const landings: Landing[] = [];
  let sideJoined = 0;
  const sideSkipped: SkippedSideTouch[] = [];
  ends.forEach((e, k) => {
    const mine = endPiece(e.pipe, e.end);
    // End to end: ends within the tolerance of each other form one junction.
    for (const m of endGrid.near(e.x, e.y, tol)) {
      if (m === k) continue;
      const o = ends[m] as (typeof ends)[number];
      if (o.pipe === e.pipe) continue;
      if (Math.hypot(o.x - e.x, o.y - e.y) <= tol) {
        uf.union(mine, endPiece(o.pipe, o.end));
        endJunction.union(2 * e.pipe + e.end, 2 * o.pipe + o.end);
        pipeUf.union(e.pipe, o.pipe);
      }
    }
    // Side touch: this end lies on another pipe's body.
    for (const j of pipeGrid.near(e.x, e.y, tol)) {
      if (j === e.pipe) continue;
      const n = nearestOnPolyline(pipeAt(j).points, e.x, e.y);
      if (n.distance > tol) continue;
      const other = pieceAt(j, n.position);
      const allowed = input.kind === 'water' || structureAt(e.x, e.y);
      if (allowed) {
        landings.push({ pipeIndex: e.pipe, end: e.end, onPipeIndex: j, position: n.position });
        pipeUf.union(e.pipe, j);
      }
      if (uf.find(mine) === uf.find(other)) continue;
      if (allowed) {
        uf.union(mine, other);
        sideJoined += 1;
      } else {
        sideSkipped.push({ pipeId: pipeAt(e.pipe).id, otherPipeId: pipeAt(j).id, x: e.x, y: e.y });
      }
    }
  });

  // ---- links: joins the data does not show ---------------------------------
  let linksApplied = 0;
  let linksIgnored = 0;
  for (const link of input.links ?? []) {
    const fromIdx = pipeIndex.get(link.from.pipeId);
    const toIdx = pipeIndex.get(link.to.pipeId);
    if (fromIdx === undefined || toIdx === undefined || fromIdx === toIdx) {
      linksIgnored += 1;
      continue;
    }
    const mine = endPiece(fromIdx, link.from.end);
    if ('end' in link.to) {
      uf.union(mine, endPiece(toIdx, link.to.end));
      endJunction.union(2 * fromIdx + link.from.end, 2 * toIdx + link.to.end);
      pipeUf.union(fromIdx, toIdx);
    } else {
      const pos = Math.min(Math.max(link.to.position, 0), (pipeNodes[toIdx] as PipeNode).length);
      uf.union(mine, pieceAt(toIdx, pos));
      landings.push({ pipeIndex: fromIdx, end: link.from.end, onPipeIndex: toIdx, position: pos });
      pipeUf.union(fromIdx, toIdx);
    }
    linksApplied += 1;
  }

  // ---- segments ----------------------------------------------------------
  const rootToSegment = new Map<number, number>();
  const pieceSegment = new Int32Array(pieceCount);
  const segLengths: number[] = [];
  const segPipes: Set<string>[] = [];
  usable.forEach((_, i) => {
    const node = pipeNodes[i] as PipeNode;
    for (let k = 0; k <= node.cutPositions.length; k += 1) {
      const root = uf.find(piece(i, k));
      let seg = rootToSegment.get(root);
      if (seg === undefined) {
        seg = segLengths.length;
        rootToSegment.set(root, seg);
        segLengths.push(0);
        segPipes.push(new Set());
      }
      pieceSegment[piece(i, k)] = seg;
      const from = k === 0 ? 0 : (node.cutPositions[k - 1] as number);
      const to = k === node.cutPositions.length ? node.length : (node.cutPositions[k] as number);
      segLengths[seg] = (segLengths[seg] as number) + (to - from);
      // A sliver at the end of a cut pipe is the node side of a valve, not pipe that is in the segment.
      const sliver = node.cutPositions.length > 0 && node.length > 2 * tol && to - from <= tol;
      if (!sliver) (segPipes[seg] as Set<string>).add(node.id);
    }
  });
  const segments: Segment[] = segLengths.map((length, id) => ({ id, length, pipeIds: [...(segPipes[id] as Set<string>)] }));

  // ---- boundaries: where a valve really separates two segments -----------
  const boundaries: Boundary[] = [];
  const boundariesOf = new Map<number, number[]>();
  const attach = (seg: number, idx: number): void => {
    const list = boundariesOf.get(seg);
    if (list) list.push(idx);
    else boundariesOf.set(seg, [idx]);
  };
  pipeNodes.forEach((node, i) => {
    node.cutPositions.forEach((_, k) => {
      const a = pieceSegment[piece(i, k)] as number;
      const b = pieceSegment[piece(i, k + 1)] as number;
      if (a === b) return; // a valve in a loop with no other valve does not separate anything
      const idx = boundaries.length;
      boundaries.push({ a, b, valveIds: (node.cutValves[k] as string[]).slice() });
      attach(a, idx);
      attach(b, idx);
    });
  });

  const junctionNumber = new Map<number, number>();
  const junctionOfEnd = new Int32Array(usable.length * 2);
  const junctionEnds: number[][] = [];
  for (let k = 0; k < usable.length * 2; k += 1) {
    const root = endJunction.find(k);
    let num = junctionNumber.get(root);
    if (num === undefined) {
      num = junctionEnds.length;
      junctionNumber.set(root, num);
      junctionEnds.push([]);
    }
    junctionOfEnd[k] = num;
    (junctionEnds[num] as number[]).push(k);
  }
  const compNumber = new Map<number, number>();
  const pipeComponent = new Int32Array(usable.length);
  for (let i = 0; i < usable.length; i += 1) {
    const root = pipeUf.find(i);
    let num = compNumber.get(root);
    if (num === undefined) {
      num = compNumber.size;
      compNumber.set(root, num);
    }
    pipeComponent[i] = num;
  }

  return {
    pipeReversed: usable.map((p) => p.reversed === true),
    junctionOfEnd,
    junctionEnds,
    landings,
    pipeComponent,
    kind: input.kind,
    tolerance: tol,
    pipes: pipeNodes,
    pipeIndex,
    valves: valveNodes,
    valveIndex,
    pieceSegment,
    segments,
    boundaries,
    boundariesOf,
    report: {
      pipes: usable.length,
      ignoredPipes,
      valves: valveInputs.length,
      unsnappedValves: unsnapped,
      ambiguousValves,
      sideTouchesJoined: sideJoined,
      sideTouchesSkipped: sideSkipped,
      linksApplied,
      linksIgnored,
    },
  };
}

/** The segment holding the point `position` metres along pipe `pipeId`. */
export function segmentAt(net: Network, pipeId: string, position: number): number | undefined {
  const i = net.pipeIndex.get(pipeId);
  if (i === undefined) return undefined;
  const node = net.pipes[i] as PipeNode;
  const pos = Math.min(Math.max(position, 0), node.length);
  let k = 0;
  while (k < node.cutPositions.length && (node.cutPositions[k] as number) < pos) k += 1;
  return net.pieceSegment[node.firstPiece + k] as number;
}
