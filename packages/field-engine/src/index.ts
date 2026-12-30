// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The field engine surface.
 *
 * Everything the native field client needs to decide about a record
 * (is it valid, what is visible, what does a queued edit fold to, is
 * a row claimable, how does an HTTP status classify) lives in
 * `packages/form-schema` and `packages/shared-types` and already runs
 * unchanged on the server and in the web client. This file puts a
 * flat, JSON-in JSON-out face on those functions, and build.mjs turns
 * it into one dependency-free script that an embedded JS engine on
 * the phone loads at startup. The Kotlin side never reimplements any
 * of it; it marshals data classes to JSON and calls `call`.
 *
 * Rules for this file, in order of how much they matter:
 *
 *   1. Nothing here decides anything. A function in SURFACE unpacks
 *      one argument object, calls the shared implementation, and
 *      returns its result. If you find yourself writing an `if` that
 *      is not about argument shape, it belongs in the package that
 *      owns the behaviour.
 *   2. The names in SURFACE and the argument shapes are shipped
 *      contract. An installed app calls them by string. Add freely;
 *      rename or reshape only with an ENGINE_VERSION bump and a note
 *      in the README.
 *   3. Sibling packages are imported by relative SOURCE path, not by
 *      package name. esbuild then tree-shakes ESM modules instead of
 *      swallowing a CommonJS dist whole, and the bundle carries the
 *      files listed in docs/mobile-field-app.md and nothing else.
 *   4. No platform globals. The bundle runs where there is no
 *      `console`, no timers, no `TextEncoder` and no `fetch`. The
 *      spec loads it into a bare vm context to prove that.
 *   5. Time is an argument. Anything that depends on the clock takes
 *      `nowMs` from the caller, so the host controls it and tests are
 *      deterministic. (The form builtins `today` / `now` are the one
 *      exception, and they are the same exception on the web.)
 */

import {
  ENGINE_VERSION,
  applyCalculations,
  clearNarrowedAnswers,
  engineRequirement,
  evaluateFormState,
  generateFormFromLayer,
  pruneHidden,
  validate,
  type AutoFormOptions,
  type FormSchema,
  type LayerForGeneration,
  type Response,
} from '../../form-schema/src/index';
import {
  validateFeatureProperties,
  type ValidateFeatureOptions,
} from '../../shared-types/src/feature-validate';
import type { FeatureField } from '../../shared-types/src/data-layer';
import {
  isServerStampedField,
  stampSubmissionMetadata,
  type SubmissionStampContext,
} from '../../shared-types/src/submission-stamp';
import { matchesFilter } from '../../shared-types/src/filter-match';
import {
  canonicalLayerSchema,
  type LayerSchemaFieldForHash,
} from '../../shared-types/src/layer-schema-canonical';
import { prepare, runCheck, runTrace } from '../../network-trace/src/index';
import type {
  CheckOptions,
  GeoFeature,
  PrepareConfig,
  Prepared,
  StructureFeature,
  TraceRequest,
} from '../../network-trace/src/index';
import type { MapLayerFilter } from '../../shared-types/src/map';
import { foldQueuedChain, foldQueuedEdits, type FoldableEdit } from '../../shared-types/src/queue-fold';
import {
  QUEUE_CLAIM_STALE_MS,
  isQueueRowClaimable,
  isQueueRowOwnedBy,
  queueChainHeads,
  queueRowWaitsForParent,
  queueRetryDelayMs,
  type ClaimOptions,
  type OwnedRow,
  type ParentKeyLink,
  type ParentWaitRow,
  type ReplayableRow,
} from '../../shared-types/src/queue-replay';
import {
  isOwnEditEcho,
  replayOutcomeForStatus,
  type EchoEdit,
  type EchoFeature,
} from '../../shared-types/src/sync-outcome';
import {
  deltaChangeProperties,
  nextDeltaStep,
  type DeltaChangeLike,
  type DeltaPageLike,
} from '../../shared-types/src/delta-sync';
import { sanitizeOfflineMessage } from '../../shared-types/src/offline-message';
import { validateGeometry } from '../../shared-types/src/geometry-validate';
import { parseNmeaLines, type NmeaBuilderState } from '../../shared-types/src/nmea';
import { stampGpsMetadata, type GpsPosition } from '../../shared-types/src/gps-metadata-stamp';
import { placedAtGpsFix } from '../../shared-types/src/gps-placement';
import { evaluateFix, resolveRequiredAccuracy } from '../../shared-types/src/gps-accuracy';
import {
  buildTapFeature,
  tapBoardProblems,
  type TapButton,
} from '../../shared-types/src/tap-buttons';
import {
  applyLayerRules,
  validateLayerRules,
  type ApplyRulesInput,
  type LayerRule,
  type RuleSource,
} from '../../shared-types/src/layer-rules';

/**
 * The one loaded network, and the one being loaded. Phones keep a single
 * network: a large one can take hundreds of MB of the engine's heap, and
 * the host decides when to switch. Loading comes in batches so the host
 * never has to build one string holding every feature.
 */
let loaded: { key: string; prepared: Prepared } | null = null;
let loading: {
  key: string;
  config: PrepareConfig;
  pipes: GeoFeature[];
  valves: GeoFeature[];
  structures: StructureFeature[];
} | null = null;

function networkFor(key: string): Prepared {
  if (!loaded || loaded.key !== key) throw new Error('network-not-loaded');
  return loaded.prepared;
}

/**
 * Every function the host can call, keyed by its wire name. Each takes
 * exactly one JSON-shaped argument object and returns a JSON-shaped
 * value. Grouped by prefix: `engine.`, `form.`, `feature.`, `filter.`,
 * `queue.`, `sync.`, `message.`.
 */
export const SURFACE = {
  /** Which engine this is. The host compares `engineVersion` against
   *  the `requiredEngineVersion` stamped on each form. */
  'engine.info': (): {
    engineVersion: number;
    queueClaimStaleMs: number;
    functions: string[];
  } => ({
    engineVersion: ENGINE_VERSION,
    queueClaimStaleMs: QUEUE_CLAIM_STALE_MS,
    functions: SURFACE_NAMES,
  }),

  /** The engine version a form needs, and what this build did not
   *  recognise in it. */
  'form.requirement': (a: { form: FormSchema }) => engineRequirement(a.form),

  /** Validate a response. Same result the server produces on submit. */
  'form.validate': (a: { form: FormSchema; response: Response }) =>
    validate(a.form, a.response),

  /** Visible / required / read-only for every question occurrence. */
  'form.state': (a: { form: FormSchema; response: Response }) =>
    evaluateFormState(a.form, a.response),

  /** Recompute every `calculate` and return the updated response. */
  'form.applyCalculations': (a: { form: FormSchema; response: Response }) =>
    applyCalculations(a.form, a.response),

  /** Strip hidden questions' values before submit. */
  'form.pruneHidden': (a: { form: FormSchema; response: Response }) =>
    pruneHidden(a.form, a.response),

  /** The response after a change the person made, with answers the change took out of
   *  their narrowed choice list removed, and a note per removal. Call it on a change
   *  event only, with `before` and `after` taken from that change, never on load. */
  'form.clearNarrowed': (a: { form: FormSchema; before: Response; after: Response }) =>
    clearNarrowedAnswers(a.form, a.before, a.after),

  /** The no-authoring fallback: a form derived from a layer schema. */
  'form.fromLayer': (a: { layer: LayerForGeneration; options: AutoFormOptions }) =>
    generateFormFromLayer(a.layer, a.options),

  /** Validate and coerce feature attributes against a layer schema.
   *  Persist `value`, not the input, when `ok`. */
  'feature.validate': (a: {
    fields?: FeatureField[];
    properties?: Record<string, unknown>;
    options?: ValidateFeatureOptions;
  }) => validateFeatureProperties(a.fields, a.properties, a.options ?? {}),

  /** Fill `submitted_at` / `submitted_by` where the layer declares them. */
  'feature.stamp': (a: {
    fields?: FeatureField[];
    properties: Record<string, unknown>;
    context: SubmissionStampContext;
  }) => stampSubmissionMetadata(a.fields, a.properties, a.context),

  /** Is a placed geometry fit to save: enough vertices, sane
   *  coordinates, no self-crossing polygon ring. `expected` is the
   *  layer's geometry type when it has one. */
  'geometry.validate': (a: {
    geometry: unknown;
    expected?: 'Point' | 'LineString' | 'Polygon';
  }) => validateGeometry(a.geometry, a.expected),

  /** Fill the GPS metadata columns a layer declares (accuracy,
   *  altitude, fix time, ...) from the device fix, when the geometry
   *  is a point placed at that fix. Returns the properties, changed
   *  or not. A value already in `properties` is never overwritten. */
  'feature.stampGps': (a: {
    fields?: FeatureField[];
    properties?: Record<string, unknown>;
    geometry?: { type: string; coordinates?: unknown } | null;
    fix?: GpsPosition | null;
    /** The accuracy requirement in force on the device, in metres
     *  (see `gps.accuracy`). When set, a `gps_below_requirement`
     *  column is stamped true or false. */
    requiredAccuracyM?: number | null;
  }) => {
    const properties = a.properties ?? {};
    const fix = a.fix ?? null;
    return placedAtGpsFix(a.geometry, fix)
      ? stampGpsMetadata(a.fields ?? [], properties, fix, a.requiredAccuracyM ?? null)
      : properties;
  },

  /** Tap mode: the record one tap on a tap button makes (a point at
   *  the fix, the button's presets, the GPS columns the layer declares,
   *  flagged when the fix misses the requirement). Never refuses a bad
   *  fix; the host warns and still saves it. */
  'tap.build': (a: {
    button: TapButton;
    fields?: FeatureField[];
    fix: GpsPosition;
    collectionRequiredM?: number | null;
    userRequiredM?: number | null;
  }) =>
    buildTapFeature({
      button: a.button,
      fields: a.fields ?? [],
      fix: a.fix,
      collectionRequiredM: a.collectionRequiredM ?? null,
      userRequiredM: a.userRequiredM ?? null,
    }),

  /** Problems with a collection's stored tap board; empty means usable. */
  'tap.validate': (a: { board: unknown }) => tapBoardProblems(a.board),

  /** Run a layer's rules (calculations, then constraints) on one
   *  feature's properties. The server runs the same function on every
   *  write and its answer is the one stored. A rule reading a table
   *  not listed in `sources` is skipped and reported. */
  'rules.apply': (a: ApplyRulesInput) => applyLayerRules(a),

  /** Check a layer's rules when they are saved; empty means fit to store. */
  'rules.validate': (a: {
    rules: LayerRule[];
    fields: FeatureField[];
    sources?: RuleSource[];
  }) => validateLayerRules(a.rules, a.fields, a.sources ?? []),

  /** The GPS accuracy rule: the requirement in force (the stricter of
   *  the collection's and the user's own, never looser than the
   *  collection's) and whether a fix meets it. `accuracyM` is null when
   *  there is no fix. Show the warning when `flag` is true. */
  'gps.accuracy': (a: {
    accuracyM?: number | null;
    collectionM?: number | null;
    userM?: number | null;
  }) => {
    const requiredM = resolveRequiredAccuracy(a.collectionM, a.userM);
    return { requiredM, ...evaluateFix(a.accuracyM, requiredM) };
  },

  /** External GNSS receivers: NMEA lines in, fixes out. Pass the `state`
   *  a previous call returned (or none) so GSA, GST and RMC lines carry
   *  into the GGA that closes a fix. Same parser the web client runs. */
  'gnss.parse': (a: { lines: string[]; state?: Partial<NmeaBuilderState> | null; nowMs: number }) =>
    parseNmeaLines(a.lines ?? [], a.state ?? null, a.nowMs),

  /** Whether a column is one the server fills, so no form should ask. */
  'feature.isServerStampedField': (a: { name: string }) => isServerStampedField(a.name),

  /** The text a layer schema hashes to. The host hashes it with
   *  SHA-256 and keeps the first 16 hex characters, which is what the
   *  web runtime stores as `schemaHash`. */
  'feature.schemaCanonical': (a: { fields: LayerSchemaFieldForHash[] }) =>
    canonicalLayerSchema(a.fields),

  /** Evaluate a map layer filter against one row's attributes. */
  'filter.matches': (a: {
    properties?: Record<string, unknown> | null;
    filter?: MapLayerFilter | null;
  }) => matchesFilter(a.properties, a.filter),

  /** Fold a new edit onto an unsynced prior edit of the same feature. */
  'queue.fold': (a: { prior: FoldableEdit; next: FoldableEdit }) =>
    foldQueuedEdits(a.prior, a.next),

  /** Fold a whole chain of edits, oldest first. */
  'queue.foldChain': (a: { chain: FoldableEdit[] }) => foldQueuedChain(a.chain),

  /** Backoff after this many failures, in milliseconds. */
  'queue.retryDelayMs': (a: { retryCount?: number }) => queueRetryDelayMs(a.retryCount),

  /** Whether a queued row may be picked up at `nowMs`. */
  'queue.isClaimable': (a: { row: ReplayableRow; nowMs: number; options?: ClaimOptions }) =>
    isQueueRowClaimable(a.row, a.nowMs, a.options ?? {}),

  /** Whether the signed-in account may see or send this row. */
  'queue.isOwnedBy': (a: { row: OwnedRow; currentUserId: string | null }) =>
    isQueueRowOwnedBy(a.row, a.currentUserId),

  /** The rows to replay this pass: at most one per feature, oldest
   *  first, and only when that oldest row is claimable. Rows come
   *  back as given, so the host can carry any extra fields through. */
  'queue.chainHeads': <T extends ReplayableRow>(a: {
    rows: T[];
    nowMs: number;
    options?: ClaimOptions;
  }) => queueChainHeads(a.rows, a.nowMs, a.options ?? {}),

  /** Whether an insert into a related table must wait because the parent
   *  it names is an insert still in the queue (`unsentInserts` are their
   *  global ids). The portal refuses a child whose parent is missing. */
  'queue.waitsForParent': (a: {
    row: ParentWaitRow;
    unsentInserts: string[];
    links: ParentKeyLink[];
  }) => queueRowWaitsForParent(a.row, a.unsentInserts, a.links),

  /** Classify the HTTP status of a replayed edit: done, retry, rejected. */
  'sync.outcome': (a: {
    status: number;
    op: 'insert' | 'update' | 'delete';
    code?: string | null;
  }) => replayOutcomeForStatus(a.status, a.op, a.code),

  /** Whether a 409 on a replayed update is this device's own earlier
   *  write whose response was lost. True means the row is done. */
  'sync.isOwnEditEcho': (a: { edit: EchoEdit; current: EchoFeature | null }) =>
    isOwnEditEcho(a.edit, a.current),

  /** After applying a delta page requested with `since`: what to
   *  request next, or which cursor to store. docs/sync-protocol.md. */
  'sync.deltaNext': (a: { page: DeltaPageLike; since: number }) =>
    nextDeltaStep(a.page, a.since),

  /** Properties for the cached row a non-delete delta change upserts,
   *  including the `_observation_id` conflict token. */
  'sync.deltaProperties': (a: {
    change: DeltaChangeLike;
    prior?: Record<string, unknown> | null;
  }) => deltaChangeProperties(a.change, a.prior ?? null),

  /** Start loading a network under `key`. Drops the network held now. */
  'network.begin': (a: { key: string; config: PrepareConfig }) => {
    loaded = null;
    loading = { key: a.key, config: a.config, pipes: [], valves: [], structures: [] };
    return { ok: true };
  },

  /** Add a batch of features (geometry plus the fields named in the
   *  config, nothing else) to the network being loaded. */
  'network.add': (a: {
    key: string;
    layer: 'pipes' | 'valves' | 'structures';
    features: GeoFeature[];
  }) => {
    if (!loading || loading.key !== a.key) throw new Error('network-not-loading');
    const into = loading[a.layer];
    if (!into) throw new Error('bad-layer');
    for (const f of a.features) into.push(f);
    return { count: into.length };
  },

  /** Build the network from everything added. */
  'network.finish': (a: { key: string }) => {
    if (!loading || loading.key !== a.key) throw new Error('network-not-loading');
    const l = loading;
    loading = null;
    const prepared = prepare(l.config, l.pipes, l.valves, l.structures);
    loaded = { key: l.key, prepared };
    return { skipped: prepared.skipped };
  },

  /** Drop the loaded or half-loaded network. */
  'network.unload': (a: { key: string }) => {
    const had = loaded?.key === a.key || loading?.key === a.key;
    if (loaded?.key === a.key) loaded = null;
    if (loading?.key === a.key) loading = null;
    return { removed: had };
  },

  /** Connected, upstream, downstream or valve isolation from a spot. */
  'network.trace': (a: { key: string; request: TraceRequest }) => runTrace(networkFor(a.key), a.request),

  /** The plain-words connectivity checker. */
  'network.check': (a: { key: string; options?: CheckOptions }) => runCheck(networkFor(a.key), a.options ?? {}),

  /** Coerce a stored sync message into the code-plus-params envelope. */
  'message.sanitize': (a: { message: unknown }) => sanitizeOfflineMessage(a.message),
} as const;

export type SurfaceName = keyof typeof SURFACE;

/** Sorted so `engine.info` is stable across builds. */
export const SURFACE_NAMES: string[] = Object.keys(SURFACE).sort();

export type CallResult =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: { code: 'unknown-function' | 'bad-argument' | 'threw'; message: string };
    };

/**
 * The one entry point the host binds. String in, string out, never
 * throws: a host that has to handle a JS exception across a JNI
 * boundary is a host with a crash it cannot attribute. Errors come
 * back as data with a code the host can switch on.
 *
 * `argsJson` is the JSON text of the function's single argument
 * object; `"{}"` when it takes none.
 */
export function call(name: string, argsJson: string): string {
  return JSON.stringify(callParsed(name, argsJson));
}

function callParsed(name: string, argsJson: string): CallResult {
  if (!Object.prototype.hasOwnProperty.call(SURFACE, name)) {
    return {
      ok: false,
      error: { code: 'unknown-function', message: `No such function: ${name}` },
    };
  }
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch (e) {
    return { ok: false, error: { code: 'bad-argument', message: describe(e) } };
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return {
      ok: false,
      error: { code: 'bad-argument', message: 'Argument must be a JSON object' },
    };
  }
  try {
    const fn = SURFACE[name as SurfaceName] as (a: unknown) => unknown;
    const result = fn(args);
    return { ok: true, result: result === undefined ? null : result };
  } catch (e) {
    return { ok: false, error: { code: 'threw', message: describe(e) } };
  }
}

function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

export { ENGINE_VERSION };
