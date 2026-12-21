// SPDX-License-Identifier: AGPL-3.0-or-later
// Shapes shared by the network builder and the traces. Every coordinate is
// planar metres: callers project longitude and latitude to a local metric
// system first, so a tolerance of 0.5 means half a metre on the ground.

export interface Pt {
  x: number;
  y: number;
}

export interface PipeInput {
  id: string;
  /** The line is drawn against the flow. Gravity traces use the drawn direction unless this is set. */
  reversed?: boolean;
  /** At least two points. Bends are fine; only the two ends and the length matter for joins. */
  points: Pt[];
}

export interface ValveInput {
  id: string;
  x: number;
  y: number;
  /** The valve is shut in normal operation (a zone boundary). It always separates and is never asked to be closed. */
  closed?: boolean;
  /** Id of the pipe the record says it belongs to. Used only to break a tie at a junction. */
  pipeHint?: string;
}

export interface StructureInput {
  id: string;
  x: number;
  y: number;
}

/**
 * "water": pipes under pressure, a pipe end touching the side of another pipe joins it (a tee).
 * "gravity": sewer and storm. Pipes legitimately cross and touch without connecting, so a side
 * touch joins only where a structure (manhole, inlet) sits at that spot.
 */
export type NetworkKind = 'water' | 'gravity';

/**
 * A join the data does not show, stored beside it ("connect them"). The source geometry is never
 * edited. Either two pipe ends, or a pipe end and a spot along another pipe.
 */
export interface Link {
  /** Stable id. Findings about this link are keyed by it, so dismissing one survives other links being added or removed. */
  id?: string;
  /** `at` is where the end was on the map when the link was made. With it the link is re-found by place, not by index. */
  from: { pipeId: string; end: 0 | 1; at?: Pt };
  to: { pipeId: string; end: 0 | 1; at?: Pt } | { pipeId: string; position: number; at?: Pt };
}

export interface BuildInput {
  kind: NetworkKind;
  pipes: PipeInput[];
  valves?: ValveInput[];
  structures?: StructureInput[];
  links?: Link[];
}

export interface BuildOptions {
  /** Metres. Default 0.5. */
  tolerance?: number;
  /** Metres. A valve at the end of a pipe with another pipe this close beyond it is reported. Default 5. */
  endGapRange?: number;
}

export interface PipeNode {
  id: string;
  length: number;
  /** Positions along the pipe where valves cut it, ascending, after merging stacked valves. */
  cutPositions: number[];
  /** Valve ids at each cut, parallel to cutPositions. */
  cutValves: string[][];
  /** Index of this pipe's first piece. A pipe with n cuts has n + 1 pieces. */
  firstPiece: number;
}

export interface ValveNode {
  id: string;
  closed: boolean;
  /** Several pipes met at this valve and the data cannot say which one it closes. A stable guess was made. */
  ambiguous: boolean;
  /** Where it landed, or null when no pipe lay within the tolerance. */
  snapped: { pipeIndex: number; position: number; distance: number } | null;
  /** The nearest pipe of another connected piece within the end-gap range: a stub-out that may really continue. */
  endGap: { pipeId: string; distance: number } | null;
}

export interface Segment {
  id: number;
  /** Metres of pipe in this segment. */
  length: number;
  pipeIds: string[];
}

/** A place where valves separate two different segments. */
export interface Boundary {
  a: number;
  b: number;
  valveIds: string[];
}

/** A pipe end that touches the side of another pipe where the rules say it does not join. */
export interface SkippedSideTouch {
  pipeId: string;
  otherPipeId: string;
  x: number;
  y: number;
}

export interface BuildReport {
  pipes: number;
  /** Pipes with fewer than two points or no length, which are ignored. */
  ignoredPipes: string[];
  valves: number;
  /** Valves with no pipe within the tolerance. They cut nothing. */
  unsnappedValves: string[];
  /** Valves where the pipe they close is a guess. Isolations that use one carry a warning. */
  ambiguousValves: string[];
  sideTouchesJoined: number;
  sideTouchesSkipped: SkippedSideTouch[];
  /** Links applied, and links that named a pipe that is not in the network. */
  linksApplied: number;
  linksIgnored: number;
  /** Links not applied because a pipe is gone or an anchored end has moved. `index` is the place in the input list. */
  staleLinks: { index: number; reason: 'pipeGone' | 'moved' }[];
}

/** A pipe end lying on the side of another pipe where the rules say they join. */
export interface Landing {
  pipeIndex: number;
  end: 0 | 1;
  onPipeIndex: number;
  /** Metres along the pipe it lands on. */
  position: number;
}

/** A pipe end lying on the side of another pipe where the rules say they join. */
export interface Landing {
  pipeIndex: number;
  end: 0 | 1;
  onPipeIndex: number;
  /** Metres along the pipe it lands on. */
  position: number;
}

export interface Network {
  kind: NetworkKind;
  tolerance: number;
  pipes: PipeNode[];
  pipeIndex: ReadonlyMap<string, number>;
  valves: ValveNode[];
  valveIndex: ReadonlyMap<string, number>;
  /** pieceSegment[piece] is the segment that piece belongs to. */
  pieceSegment: Int32Array;
  segments: Segment[];
  boundaries: Boundary[];
  /** boundary indexes touching each segment, by segment id. */
  boundariesOf: ReadonlyMap<number, number[]>;
  report: BuildReport;
  /** pipeReversed[i] is true when pipe i flows from its last point to its first. */
  pipeReversed: boolean[];
  /** Junction number of each pipe end, indexed 2 * pipe + end. Ends within the tolerance share a junction. */
  junctionOfEnd: Int32Array;
  /** Pipe ends (2 * pipe + end) at each junction, by junction number. */
  junctionEnds: number[][];
  landings: Landing[];
  /** Everything reachable ignoring valves shares a number here, by pipe index. */
  pipeComponent: Int32Array;
}
