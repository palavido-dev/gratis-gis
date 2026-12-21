// SPDX-License-Identifier: AGPL-3.0-or-later
// "Shut off here": which valves to close, and what goes out of service.
import { segmentAt } from './build.js';
import type { PipeRange } from './flow.js';
import type { Network } from './types.js';

export interface IsolateOptions {
  /** Valves that will not turn. The trace widens past them to the next valves out. */
  inoperableValves?: readonly string[];
}

export interface IsolationResult {
  /** Pipes with any length inside the out-of-service area. */
  pipeIds: string[];
  /** Metres of pipe out of service. */
  length: number;
  /** Valves to close, in a stable order. */
  valvesToClose: string[];
  /** Boundary valves that are already shut in normal operation. */
  alreadyClosed: string[];
  /** Valves that would not turn, and so were stepped past. */
  widenedAcross: string[];
  /** The out-of-service stretches of each pipe, in metres along the drawn line. A pipe cut by a valve shows only the side that is out. */
  ranges: PipeRange[];
  /** Segment ids that make up the out-of-service area. */
  segmentIds: number[];
  /** Boundary valves with no pipe beyond them (a stub-out). Nothing to close there. */
  endOfLine: string[];
  /** Things to check before sending a crew. */
  warnings: IsolationWarning[];
}

export type IsolationWarning =
  | { kind: 'ambiguousValve'; valveId: string }
  /** A stub-out valve with a pipe of another piece just beyond it: the line may really continue and the data does not join it. */
  | { kind: 'endOfLineGap'; valveId: string; otherPipeId: string; distance: number };

/**
 * `target.position` is metres along the pipe where the break is. Callers should always pass the
 * clicked position: the default (the middle of the pipe) is arbitrary when a valve sits there.
 */
export function isolate(
  net: Network,
  target: { pipeId: string; position?: number },
  options: IsolateOptions = {},
): IsolationResult | undefined {
  const pipeIdx = net.pipeIndex.get(target.pipeId);
  if (pipeIdx === undefined) return undefined;
  const pipe = net.pipes[pipeIdx];
  if (!pipe) return undefined;
  const start = segmentAt(net, target.pipeId, target.position ?? pipe.length / 2);
  if (start === undefined) return undefined;

  const broken = new Set(options.inoperableValves ?? []);
  const region = new Set<number>([start]);
  const widened = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const seg of [...region]) {
      for (const bIdx of net.boundariesOf.get(seg) ?? []) {
        const b = net.boundaries[bIdx];
        if (!b) continue;
        const other = b.a === seg ? b.b : b.a;
        if (region.has(other) || beyondIsEmpty(net, other, seg)) continue;
        // A cut with a working or already shut valve holds. Only a cut whose valves all refuse to turn is stepped past.
        const holds = b.valveIds.some((id) => {
          const v = net.valves[net.valveIndex.get(id) ?? -1];
          return v !== undefined && (v.closed || !broken.has(id));
        });
        if (holds) continue;
        for (const id of b.valveIds) widened.add(id);
        region.add(other);
        changed = true;
      }
    }
  }

  const toClose = new Set<string>();
  const endOfLine = new Set<string>();
  const already = new Set<string>();
  for (const seg of region) {
    for (const bIdx of net.boundariesOf.get(seg) ?? []) {
      const b = net.boundaries[bIdx];
      if (!b) continue;
      const other = b.a === seg ? b.b : b.a;
      if (region.has(other)) continue;
      if (beyondIsEmpty(net, other, seg)) {
        for (const id of b.valveIds) endOfLine.add(id);
        continue;
      }
      for (const id of b.valveIds) {
        const v = net.valves[net.valveIndex.get(id) ?? -1];
        if (!v || (broken.has(id) && !v.closed)) continue;
        (v.closed ? already : toClose).add(id);
      }
    }
  }

  const pipeIds = new Set<string>();
  let length = 0;
  for (const seg of region) {
    const s = net.segments[seg];
    if (!s) continue;
    length += s.length;
    for (const id of s.pipeIds) pipeIds.add(id);
  }
  return {
    ranges: regionRanges(net, region),
    pipeIds: [...pipeIds].sort(),
    length,
    valvesToClose: [...toClose].sort(),
    alreadyClosed: [...already].sort(),
    widenedAcross: [...widened].sort(),
    segmentIds: [...region].sort((x, y) => x - y),
    endOfLine: [...endOfLine].sort(),
    warnings: [
      ...[...toClose, ...already]
        .filter((id) => net.valves[net.valveIndex.get(id) ?? -1]?.ambiguous === true)
        .sort()
        .map((valveId): IsolationWarning => ({ kind: 'ambiguousValve', valveId })),
      ...[...endOfLine].sort().flatMap((valveId): IsolationWarning[] => {
        const gap = net.valves[net.valveIndex.get(valveId) ?? -1]?.endGap;
        return gap ? [{ kind: 'endOfLineGap', valveId, otherPipeId: gap.pipeId, distance: gap.distance }] : [];
      }),
    ],
  };
}

/**
 * A segment with no pipe in it is the sliver on the far side of a stub-out valve, but only when nothing
 * else leads on from it. Two valves either side of a short joint also leave an empty segment between
 * them; that one has another valve on its far side, so neither valve is an end of line.
 */
function beyondIsEmpty(net: Network, seg: number, from: number): boolean {
  if ((net.segments[seg]?.pipeIds.length ?? 0) !== 0) return false;
  for (const bIdx of net.boundariesOf.get(seg) ?? []) {
    const b = net.boundaries[bIdx];
    if (!b) continue;
    const other = b.a === seg ? b.b : b.a;
    if (other !== from && other !== seg) return false;
  }
  return true;
}

/** The stretches of each pipe whose piece lies in the region, merged where they touch. Slivers are left out. */
function regionRanges(net: Network, region: ReadonlySet<number>): PipeRange[] {
  const out: PipeRange[] = [];
  for (const node of net.pipes) {
    const merged: { from: number; to: number }[] = [];
    for (let k = 0; k <= node.cutPositions.length; k += 1) {
      const seg = net.pieceSegment[node.firstPiece + k] as number;
      if (!region.has(seg)) continue;
      const from = k === 0 ? 0 : (node.cutPositions[k - 1] as number);
      const to = k === node.cutPositions.length ? node.length : (node.cutPositions[k] as number);
      if (to - from <= net.tolerance && node.cutPositions.length > 0 && node.length > 2 * net.tolerance) continue;
      const last = merged[merged.length - 1];
      if (last && from - last.to <= net.tolerance) last.to = to;
      else merged.push({ from, to });
    }
    for (const m of merged) out.push({ pipeId: node.id, from: m.from, to: m.to });
  }
  out.sort((a, b) => (a.pipeId < b.pipeId ? -1 : a.pipeId > b.pipeId ? 1 : a.from - b.from));
  return out;
}
