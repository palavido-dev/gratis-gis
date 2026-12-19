// SPDX-License-Identifier: AGPL-3.0-or-later
export { buildNetwork, segmentAt } from './build.js';
export { isolate } from './isolate.js';
export { connected, downstream, upstream } from './flow.js';
export { checkNetwork } from './check.js';
export type { CheckOptions, CheckResult, CheckSummary, Finding } from './check.js';
export type { FlowDirection, FlowTrace, PipeRange } from './flow.js';
export type { IsolateOptions, IsolationResult, IsolationWarning } from './isolate.js';
export type {
  Boundary,
  BuildInput,
  BuildOptions,
  BuildReport,
  Landing,
  Link,
  Network,
  NetworkKind,
  PipeInput,
  PipeNode,
  Pt,
  Segment,
  SkippedSideTouch,
  StructureInput,
  ValveInput,
  ValveNode,
} from './types.js';
