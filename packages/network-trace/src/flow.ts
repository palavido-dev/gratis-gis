// SPDX-License-Identifier: AGPL-3.0-or-later
// "Everything connected", "what drains to here" and "where does it go" for
// networks whose pipes have a flow direction (sewer and storm). Valves do not
// stop these traces: a closed valve changes where water goes, but the question
// here is which pipes are linked.
//
// Direction is the drawn direction of the line, or the opposite when the pipe
// is marked reversed. Spike evidence that the drawn direction is the better
// guide: docs/design/utility-network-tracing.md section 12.
import type { Network } from './types.js';

/** A stretch of one pipe. Positions are metres along the drawn line, from < to. */
export interface PipeRange {
  pipeId: string;
  from: number;
  to: number;
}

export interface FlowTrace {
  pipes: PipeRange[];
  /** Metres of pipe covered, counting only the stretches reached. */
  length: number;
}

export type FlowDirection = 'upstream' | 'downstream';

/** Every pipe linked to this one, ignoring valves and flow direction. */
export function connected(net: Network, pipeId: string): string[] | undefined {
  const i = net.pipeIndex.get(pipeId);
  if (i === undefined) return undefined;
  const comp = net.pipeComponent[i];
  const out: string[] = [];
  net.pipes.forEach((p, k) => {
    if (net.pipeComponent[k] === comp) out.push(p.id);
  });
  return out.sort();
}

/** Water networks have no trusted flow direction, so up and downstream traces return undefined for them. */
export function downstream(net: Network, start: { pipeId: string; position?: number }): FlowTrace | undefined {
  return flowTrace(net, start, 'downstream');
}

export function upstream(net: Network, start: { pipeId: string; position?: number }): FlowTrace | undefined {
  return flowTrace(net, start, 'upstream');
}

function flowTrace(net: Network, start: { pipeId: string; position?: number }, dir: FlowDirection): FlowTrace | undefined {
  // Water pipes are drawn in whatever direction the digitizer chose and the water can run either way,
  // so an up or downstream answer from the drawn direction would be a confident guess. Refuse it.
  if (net.kind === 'water') return undefined;
  const s = net.pipeIndex.get(start.pipeId);
  if (s === undefined) return undefined;
  const startPipe = net.pipes[s];
  if (!startPipe) return undefined;
  const down = dir === 'downstream';

  const len = (i: number): number => (net.pipes[i] as { length: number }).length;
  const rev = (i: number): boolean => net.pipeReversed[i] === true;
  /** Metres along the flow for a drawn position. */
  const toFlow = (i: number, pos: number): number => (rev(i) ? len(i) - pos : pos);
  const flowEnd = (i: number): 0 | 1 => (rev(i) ? 0 : 1);

  // Per pipe, the reached stretch in flow coordinates. Downstream: from this point to the pipe's flow end.
  // Upstream: from the pipe's flow start to this point. A later visit only ever grows the stretch.
  const reach = new Map<number, number>();
  const queue: number[] = [];
  const offer = (i: number, flowPos: number): void => {
    const prev = reach.get(i);
    const better = prev === undefined || (down ? flowPos < prev : flowPos > prev);
    if (!better) return;
    reach.set(i, flowPos);
    queue.push(i);
  };
  // From a point, the trace starts where the user pointed. With no position it covers the whole pipe.
  if (start.position === undefined) offer(s, down ? 0 : len(s));
  else offer(s, toFlow(s, Math.min(Math.max(start.position, 0), len(s))));

  const landingsOnto = new Map<number, number[]>();
  const landingsFrom = new Map<number, number[]>();
  net.landings.forEach((l, k) => {
    (landingsOnto.get(l.onPipeIndex) ?? landingsOnto.set(l.onPipeIndex, []).get(l.onPipeIndex)!).push(k);
    (landingsFrom.get(l.pipeIndex) ?? landingsFrom.set(l.pipeIndex, []).get(l.pipeIndex)!).push(k);
  });

  while (queue.length > 0) {
    const p = queue.pop() as number;
    const at = reach.get(p) as number;
    // The end of the stretch that leads on: the flow end going down, the flow start going up.
    const leadEnd = down ? flowEnd(p) : ((1 - flowEnd(p)) as 0 | 1);
    const junction = net.junctionOfEnd[2 * p + leadEnd] as number;
    for (const k of net.junctionEnds[junction] ?? []) {
      const q = k >> 1;
      const qEnd = (k & 1) as 0 | 1;
      if (q === p) continue;
      // Going down, flow carries on into pipes that START here. Going up, it comes from pipes that END here.
      const qIsFlowEnd = qEnd === flowEnd(q);
      if (down ? !qIsFlowEnd : qIsFlowEnd) offer(q, down ? 0 : len(q));
    }
    // Landings of this pipe's lead end onto the side of another pipe.
    for (const li of landingsFrom.get(p) ?? []) {
      const l = net.landings[li];
      if (!l || l.end !== leadEnd) continue;
      const m = l.onPipeIndex;
      const fm = toFlow(m, l.position);
      offer(m, fm);
    }
    // Pipes whose end or start sits on the side of this one, within the stretch reached.
    for (const li of landingsOnto.get(p) ?? []) {
      const l = net.landings[li];
      if (!l) continue;
      const q = l.pipeIndex;
      const fm = toFlow(p, l.position);
      const withinReach = down ? fm >= at : fm <= at;
      if (!withinReach) continue;
      const qIsFlowEnd = l.end === flowEnd(q);
      // A pipe flowing INTO p joins upstream of the landing; a pipe leaving p takes flow downstream of it.
      if (down ? !qIsFlowEnd : qIsFlowEnd) offer(q, down ? 0 : len(q));
    }
  }

  const pipes: PipeRange[] = [];
  let length = 0;
  for (const [i, f] of reach) {
    const pipe = net.pipes[i];
    if (!pipe) continue;
    // Flow coordinates back to drawn coordinates.
    let from: number;
    let to: number;
    if (down) {
      from = rev(i) ? 0 : f;
      to = rev(i) ? len(i) - f : len(i);
    } else {
      from = rev(i) ? len(i) - f : 0;
      to = rev(i) ? len(i) : f;
    }
    // A pipe the flow only brushes at its far end (a zero-length stretch) is not part of the answer.
    if (i !== s && to - from <= net.tolerance) continue;
    pipes.push({ pipeId: pipe.id, from, to });
    length += to - from;
  }
  pipes.sort((a, b) => (a.pipeId < b.pipeId ? -1 : a.pipeId > b.pipeId ? 1 : 0));
  return { pipes, length };
}
