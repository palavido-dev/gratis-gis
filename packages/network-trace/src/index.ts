// SPDX-License-Identifier: AGPL-3.0-or-later
export { buildNetwork, segmentAt } from './build.js';
export { isolate } from './isolate.js';
export { connected, downstream, upstream } from './flow.js';
export { checkNetwork } from './check.js';
export { utmProjectionFor } from './project.js';
export type { Projection } from './project.js';
export { buildLocator } from './locate.js';
export type { Located, Locator } from './locate.js';
export { nearestOnPolyline, polylineLength, slicePolyline } from './geometry.js';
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
export { prepare, pipePartId, totalPipeLength } from './prepare.js';
export type {
  AttachedCustomer,
  CustomerIndex,
  CustomersAffected,
  GeoFeature,
  GeoLink,
  LonLat,
  PrepareConfig,
  Prepared,
  StructureFeature,
} from './prepare.js';
export { exportEpanet } from './epanet.js';
export type { EpanetOptions, EpanetReport, EpanetResult } from './epanet.js';
export { runCheck, runTrace } from './trace.js';
export type { CheckOut, FindingOut, HighlightFeature, TraceKind, TraceOutcome, TraceRequest, TraceResult, ValveOut } from './trace.js';
