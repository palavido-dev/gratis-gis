// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Layer rules (attribute rules): calculations and constraints that
 * belong to a layer, so they apply to every form, table edit, import
 * and API write, and run the same on the server and on the device.
 *
 * This file is the one place that decides what a rule means. The
 * server calls `applyLayerRules` on every write and stores its answer;
 * the field engine exposes it as `rules.apply` so a phone can run the
 * same rules offline. Design: plan/attribute-rules-design.md.
 *
 * A rule is an expression in the GratisGIS expression language
 * (./expression). Lookups use the existing `lookup(rows, key, value,
 * result)` against a source the host supplies by name. A rule whose
 * source the host does not have is skipped, never guessed: that is
 * how a rule that needs server-only data stays out of the device.
 */

import { ExpressionError, type Expr } from './expr/ast';
import { covers, geodesicDistance, type Geometry } from './expr/geo';
import {
  analyzeExpression,
  collectDataRefs,
  collectFieldRefs,
  evaluateExpressionValue,
  fieldRefTypeFor,
  parseExpression,
  type DataResolver,
  type ExpressionFeature,
  type FieldRef,
  type JsDataProvider,
  type ResolvedDataSource,
} from './expression';
import type { FeatureField } from './data-layer';

export type LayerRuleKind = 'calculate' | 'constraint' | 'link';
export type LayerRuleTrigger = 'create' | 'update' | 'both';

export interface LayerRule {
  /** Stable id, unique within the layer. */
  id: string;
  /** Short name shown in the portal. */
  name?: string;
  kind: LayerRuleKind;
  /** Field a calculate rule writes. Unused by a constraint. */
  field?: string;
  trigger: LayerRuleTrigger;
  /** Expression text. A constraint must be true for the edit to pass. Empty for a link rule. */
  expression: string;
  /**
   * Calculate only. `empty` (default) fills a blank and leaves a value
   * the person typed; `always` recalculates every time, and the apps
   * show the field read-only.
   */
  overwrite?: 'empty' | 'always';
  /** Constraint only. Shown to the person when it fails. */
  message?: string;
  /**
   * Constraint only. `block` (default) refuses the edit; `warn` allows it.
   * A constraint that errors, or whose test comes out empty, fails with
   * this severity (fails closed).
   */
  severity?: 'block' | 'warn';
  enabled?: boolean;
  /**
   * Link only: fill `field` (a parent key) from the feature of `source`
   * (a polygon layer) that the edited feature's point falls in. Exactly
   * one match fills the key. Zero or several fill nothing and come back
   * in `needsChoice`, for the app to ask. A point on a boundary counts
   * as inside.
   *
   * Caller contract for "ask once": the app asks, writes the person's
   * choice into the key field, then reruns with `geometryChanged: false`
   * (or does not rerun). A rerun with `geometryChanged: true` and no
   * `changedFields` always runs the link. Parents with a blank key are
   * ignored. On the server, a `needsChoice` that nobody answers leaves
   * the key empty, so the layer's required-key check (or its own
   * constraint) decides whether the write is refused.
   */
  source?: string;
  /** Link only: the source's field that holds the key written to `field`. */
  keyField?: string;
  /** Link only: the source's field shown to the person when they must choose. */
  labelField?: string;
  /** Link only: other fields to copy, as `{ thisLayerField: sourceField }`. */
  copy?: Record<string, string>;
}

/** Names of the tables a set of rules reads. */
export function ruleSourceNames(rules: readonly LayerRule[]): string[] {
  const names = new Set<string>();
  for (const rule of rules) {
    if (rule.enabled === false) continue;
    if (rule.kind === 'link') {
      if (rule.source) names.add(rule.source);
      continue;
    }
    try {
      for (const r of collectDataRefs(parseExpression(rule.expression))) {
        if (r.kind === 'layer') names.add(r.name);
      }
    } catch {
      // An unparseable rule is reported by validateLayerRules.
    }
  }
  return [...names];
}

/** Fields a calculate or constraint rule reads; empty when it cannot be parsed. */
export function ruleReadsFields(rule: LayerRule): string[] {
  try {
    return collectFieldRefs(parseExpression(rule.expression));
  } catch {
    return [];
  }
}

export const MAX_LAYER_RULES = 25;

/** A named source of rows a rule reads: a pick list or table the host holds. */
export interface RuleSource {
  /** The name the expression uses: `layer('Species')`. */
  name: string;
  /** A pick list's item id, so a device can fetch the same list the server reads. */
  itemId?: string;
  fields: FieldRef[];
  /** Plain rows, for a pick list or table. */
  rows: Array<Record<string, unknown>>;
  /** The row field that identifies a row, for ordering. Default `code` (a pick list). */
  idField?: string;
  /**
   * Rows with shapes, for a layer a `link` rule or a spatial function
   * reads. When present it is used in place of `rows`.
   */
  features?: Array<{ id?: string; properties: Record<string, unknown>; geometry: unknown }>;
}

export interface RuleIssue {
  ruleId: string;
  message: string;
}

const isBlank = (v: unknown) =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

function fieldRefs(fields: readonly FeatureField[]): FieldRef[] {
  return fields.map((f) => ({
    name: f.name,
    type: fieldRefTypeFor(f.type),
    label: f.label,
  }));
}

function resolverFor(sources: readonly RuleSource[]): DataResolver {
  const find = (name: string): ResolvedDataSource => {
    const s = sources.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!s) return { error: `No table or layer called "${name}" is available here` };
    return {
      key: s.name,
      label: s.name,
      fields: s.fields,
      hasGeometry: !!s.features,
      itemId: s.name,
      layerId: s.name,
    };
  };
  return {
    related: (name) => ({ error: `Related table "${name}" is not available to a rule` }),
    layer: (name) => find(name),
  };
}

// The mapped rows of a source are built once per source object, across calls
// too: a layer source of 20k rows read for 10k rows would otherwise allocate
// hundreds of millions of objects on the event loop. The arrays are shared and
// read only; the expression runtime never writes to them.
const mappedRows = new WeakMap<RuleSource, ExpressionFeature[]>();

function providerFor(sources: readonly RuleSource[]): JsDataProvider {
  const mapped = mappedRows;
  const build = (s: RuleSource): ExpressionFeature[] => {
    if (s.features) {
      return s.features.map(
        (ft, i): ExpressionFeature => ({
          kind: 'feature',
          id: String(ft.id ?? ft.properties[s.idField ?? 'code'] ?? i),
          properties: ft.properties,
          geometry: ft.geometry ?? null,
          fields: s.fields,
        }),
      );
    }
    const idField = s.idField ?? 'code';
    return s.rows.map(
      (props, i): ExpressionFeature => ({
        kind: 'feature',
        id: String(props[idField] ?? props.id ?? i),
        properties: props,
        geometry: null,
        fields: s.fields,
      }),
    );
  };
  return {
    rows(source) {
      const s = sources.find((x) => x.name === source.key);
      if (!s) return [];
      let out = mapped.get(s);
      if (!out) {
        out = build(s);
        mapped.set(s, out);
      }
      return out;
    },
  };
}

interface Parsed {
  rule: LayerRule;
  ast: Expr;
  reads: string[];
  sourceNames: string[];
}

function parseRule(rule: LayerRule): Parsed | { error: string } {
  try {
    const ast = parseExpression(rule.expression);
    return {
      rule,
      ast,
      reads: collectFieldRefs(ast),
      sourceNames: collectDataRefs(ast)
        .filter((r) => r.kind === 'layer')
        .map((r) => r.name),
    };
  } catch (e) {
    if (e instanceof ExpressionError) return { error: e.message };
    throw e;
  }
}

/**
 * Check a layer's rules when they are saved. Returns every problem
 * found; empty means the rules are fit to store. `sources` supplies the
 * tables rules read (their fields matter, their rows do not).
 */
export function validateLayerRules(
  rules: readonly LayerRule[],
  fields: readonly FeatureField[],
  sources: readonly RuleSource[] = [],
): RuleIssue[] {
  const issues: RuleIssue[] = [];
  const add = (ruleId: string, message: string) => issues.push({ ruleId, message });
  if (rules.length > MAX_LAYER_RULES) {
    add('', `A layer can have at most ${MAX_LAYER_RULES} rules`);
  }
  const ids = new Set<string>();
  const refs = fieldRefs(fields);
  const data = resolverFor(sources);
  const writes = new Map<string, string>(); // target field -> rule id
  const deps = new Map<string, string[]>(); // rule id -> fields it reads
  for (const rule of rules) {
    if (!rule.id) {
      add('', 'Every rule needs an id');
      continue;
    }
    if (ids.has(rule.id)) add(rule.id, 'Two rules have the same id');
    ids.add(rule.id);
    if (rule.kind === 'link') {
      const target = fields.find((f) => f.name === rule.field);
      const src = sources.find((x) => x.name.toLowerCase() === (rule.source ?? '').toLowerCase());
      if (!target) add(rule.id, `Field "${rule.field ?? ''}" does not exist on this layer`);
      else {
        if (writes.has(target.name)) add(rule.id, `Field "${target.name}" is already filled by another rule`);
        writes.set(target.name, rule.id);
      }
      if (!src) add(rule.id, `No layer called "${rule.source ?? ''}" is available here`);
      else {
        if (!src.features) add(rule.id, `"${src.name}" has no shapes, so a point cannot be matched to it`);
        const has = (n?: string) => !!n && src.fields.some((x) => x.name === n);
        if (!has(rule.keyField)) add(rule.id, `"${src.name}" has no field "${rule.keyField ?? ''}"`);
        else if (target) {
          const k = src.fields.find((x) => x.name === rule.keyField)!.type;
          const t = fieldRefTypeFor(target.type);
          if (k !== t && k !== 'unknown') add(rule.id, `"${rule.keyField}" is ${k} but "${target.name}" is ${t}; they must match`);
        }
        if (rule.labelField && !has(rule.labelField)) add(rule.id, `"${src.name}" has no field "${rule.labelField}"`);
        for (const [to, from] of Object.entries(rule.copy ?? {})) {
          if (!fields.some((x) => x.name === to)) add(rule.id, `Field "${to}" does not exist on this layer`);
          else {
            if (writes.has(to)) add(rule.id, `Field "${to}" is already filled by another rule`);
            writes.set(to, rule.id);
          }
          if (!has(from)) add(rule.id, `"${src.name}" has no field "${from}"`);
        }
      }
      continue;
    }
    const p = parseRule(rule);
    if ('error' in p) {
      add(rule.id, p.error);
      continue;
    }
    const a = analyzeExpression(rule.expression, { fields: refs, data });
    for (const i of a.issues) add(rule.id, i.message);
    if (rule.kind === 'constraint') {
      if (a.type && a.type !== 'boolean' && a.type !== 'unknown') {
        add(rule.id, 'A constraint must be a true/false test');
      }
      if (!rule.message?.trim()) add(rule.id, 'A constraint needs a message to show');
    } else if (rule.kind === 'calculate') {
      const target = fields.find((f) => f.name === rule.field);
      if (!target) {
        add(rule.id, `Field "${rule.field ?? ''}" does not exist on this layer`);
        continue;
      }
      if (writes.has(target.name)) {
        add(rule.id, `Field "${target.name}" is already filled by another rule`);
      }
      writes.set(target.name, rule.id);
      if (a.type === 'set' || a.type === 'feature') {
        add(rule.id, 'A calculation must produce a single value');
      }
    } else {
      add(rule.id, 'Unknown rule kind');
    }
    deps.set(rule.id, p.reads);
  }
  // A cycle: rule A reads what rule B writes and the reverse.
  const writer = new Map<string, string>();
  for (const r of rules) if (r.kind === 'calculate' && r.field) writer.set(r.field, r.id);
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const f of deps.get(id) ?? []) {
      const w = writer.get(f);
      if (w && w !== id && visit(w)) return true;
      if (w === id) return true;
    }
    state.set(id, 2);
    return false;
  };
  for (const r of rules) {
    if (deps.has(r.id) && visit(r.id)) {
      add(r.id, 'This rule depends on itself through other rules');
      break;
    }
  }
  return issues;
}

export interface RuleFailure {
  ruleId: string;
  message: string;
  severity: 'block' | 'warn';
}

export interface RuleSkip {
  ruleId: string;
  reason: 'missing-source' | 'error' | 'not-triggered' | 'has-value' | 'no-geometry';
}

export interface ApplyRulesInput {
  rules: readonly LayerRule[];
  fields: readonly FeatureField[];
  properties: Record<string, unknown>;
  operation: 'create' | 'update';
  /** Fields the edit touched. Omit to run every rule that applies. */
  changedFields?: readonly string[];
  /** Tables the host holds. A rule reading any other one is skipped. */
  sources?: readonly RuleSource[];
  geometry?: unknown;
  id?: string;
  nowMs?: number;
  /** IANA zone for today(). Pass the layer's zone; defaults to UTC. */
  timeZone?: string;
  /** On an update: did the shape move. A link rule reruns only when it did. */
  geometryChanged?: boolean;
  /**
   * The layer's parent link column. It is not a declared field, but a rule
   * may read or fill it, so it counts as a string field here. Pass it
   * whenever the layer has a parent link, on every platform.
   */
  parentKeyColumn?: string;
}

/** The fields rules see: the declared ones, plus the parent key column. */
export function ruleFieldsOf(
  fields: readonly FeatureField[],
  parentKeyColumn?: string,
): readonly FeatureField[] {
  if (!parentKeyColumn || fields.some((f) => f.name === parentKeyColumn)) return fields;
  return [...fields, { name: parentKeyColumn, type: 'string', label: parentKeyColumn, nullable: true }];
}

/** A link rule that could not pick one parent: the app asks the person. */
export interface RuleChoice {
  ruleId: string;
  /** The key field the choice will fill. */
  field: string;
  /**
   * `none`: the point is in no parent. `several`: it is in more than
   * one. `moved`: it is in exactly one, but not the one already stored.
   */
  reason: 'none' | 'several' | 'moved';
  candidates: Array<{
    key: unknown;
    label: string;
    copy: Record<string, unknown>;
    /** Metres from the point to the parent. Set for reason `none`, nearest first. */
    distanceM?: number;
  }>;
}

export interface ApplyRulesResult {
  /** The properties after calculations. The input object is not changed. */
  properties: Record<string, unknown>;
  /** Fields a rule set to a different value. */
  changed: string[];
  failures: RuleFailure[];
  skipped: RuleSkip[];
  needsChoice: RuleChoice[];
}

/** Calculations first, in dependency order, then constraints. */
function order(parsed: Parsed[]): Parsed[] {
  const calcs = parsed.filter((p) => p.rule.kind === 'calculate');
  const writer = new Map(calcs.map((p) => [p.rule.field!, p]));
  const out: Parsed[] = [];
  const seen = new Set<Parsed>();
  const visit = (p: Parsed) => {
    if (seen.has(p)) return;
    seen.add(p);
    for (const f of p.reads) {
      const w = writer.get(f);
      if (w && w !== p) visit(w);
    }
    out.push(p);
  };
  calcs.forEach(visit);
  return [...out, ...parsed.filter((p) => p.rule.kind === 'constraint')];
}

const AS: Record<string, 'number' | 'string' | 'boolean' | 'date' | 'list' | undefined> = {
  number: 'number',
  string: 'string',
  boolean: 'boolean',
  date: 'date',
  multi_select: 'list',
};

const sameKey = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');

function runLink(
  rule: LayerRule,
  input: ApplyRulesInput,
  props: Record<string, unknown>,
  sources: readonly RuleSource[],
  out: {
    changed: string[];
    skipped: RuleSkip[];
    needsChoice: RuleChoice[];
    touched: Set<string>;
  },
): void {
  const skip = (reason: RuleSkip['reason']): void => {
    out.skipped.push({ ruleId: rule.id, reason });
  };
  const src = sources.find((x) => x.name.toLowerCase() === (rule.source ?? '').toLowerCase());
  if (!src?.features || !rule.field || !rule.keyField) return skip('missing-source');
  const geom = input.geometry as Geometry | null | undefined;
  if (!geom) return skip('no-geometry');
  if (input.operation === 'update' && input.changedFields && !input.geometryChanged) {
    return skip('not-triggered');
  }
  const current = props[rule.field];
  const hasValue = !isBlank(current);
  if (hasValue && rule.overwrite !== 'always' && input.operation === 'create') return skip('has-value');
  const keyed = src.features.filter((ft) => !isBlank(ft.properties[rule.keyField!]));
  const hits = keyed.filter((ft) => covers(ft.geometry as Geometry | null, geom));
  const candidate = (ft: (typeof hits)[number], distanceM?: number) => ({
    key: ft.properties[rule.keyField!],
    label: String(ft.properties[rule.labelField ?? rule.keyField!] ?? ft.properties[rule.keyField!] ?? ''),
    copy: Object.fromEntries(Object.entries(rule.copy ?? {}).map(([to, from]) => [to, ft.properties[from]])),
    ...(distanceM !== undefined ? { distanceM: Math.round(distanceM * 10) / 10 } : {}),
  });
  const ask = (reason: RuleChoice['reason'], list: ReturnType<typeof candidate>[]): void => {
    out.needsChoice.push({ ruleId: rule.id, field: rule.field!, reason, candidates: list });
  };
  if (hits.length === 0) {
    // Nearest first, so the person's list starts with the likely one.
    const near = keyed
      .map((ft) => ({ ft, d: geodesicDistance(ft.geometry as Geometry | null, geom) }))
      .filter((x): x is { ft: (typeof hits)[number]; d: number } => x.d !== null)
      .sort((a, b) => a.d - b.d)
      .slice(0, 5)
      .map((x) => candidate(x.ft, x.d));
    return ask('none', near);
  }
  // A key that is already stored and is still one of the parents the
  // point falls in stays: refresh its copied fields, never ask again.
  const stored = hasValue ? hits.find((ft) => sameKey(ft.properties[rule.keyField!], current)) : undefined;
  if (stored) {
    for (const [to, v] of Object.entries(candidate(stored).copy)) setField(props, out, to, v);
    return;
  }
  if (hits.length > 1) return ask('several', hits.map((h) => candidate(h)));
  const only = candidate(hits[0]!);
  if (hasValue && rule.overwrite !== 'always') {
    // Moved into another parent: ask once, never relink silently.
    return ask('moved', [only]);
  }
  setField(props, out, rule.field, only.key);
  for (const [to, v] of Object.entries(only.copy)) setField(props, out, to, v);
}

function setField(
  props: Record<string, unknown>,
  out: { changed: string[]; touched: Set<string> },
  field: string,
  value: unknown,
): void {
  if (JSON.stringify(props[field] ?? null) === JSON.stringify(value ?? null)) return;
  props[field] = value ?? null;
  out.touched.add(field);
  if (!out.changed.includes(field)) out.changed.push(field);
}

function failure(rule: LayerRule, why?: string): RuleFailure {
  const message = rule.message?.trim() || 'This value is not allowed';
  return {
    ruleId: rule.id,
    message: why ? `${message} (the rule ${why})` : message,
    severity: rule.severity ?? 'block',
  };
}

function asOption(target: FeatureField | undefined): { as?: 'number' | 'string' | 'boolean' | 'date' | 'list' } {
  const as = target ? AS[target.type] : undefined;
  return as ? { as } : {};
}

export function applyLayerRules(rawInput: ApplyRulesInput): ApplyRulesResult {
  const input: ApplyRulesInput = { ...rawInput, fields: ruleFieldsOf(rawInput.fields, rawInput.parentKeyColumn) };
  const sources = input.sources ?? [];
  const refs = fieldRefs(input.fields);
  const data = resolverFor(sources);
  const rows = providerFor(sources);
  const props: Record<string, unknown> = { ...input.properties };
  const changed: string[] = [];
  const failures: RuleFailure[] = [];
  const skipped: RuleSkip[] = [];
  const needsChoice: RuleChoice[] = [];
  const touched = new Set(input.changedFields ?? []);
  const parsed: Parsed[] = [];
  const links: LayerRule[] = [];
  for (const rule of input.rules) {
    if (rule.enabled === false) continue;
    const trig = rule.trigger;
    if (trig !== 'both' && trig !== input.operation) {
      skipped.push({ ruleId: rule.id, reason: 'not-triggered' });
      continue;
    }
    if (rule.kind === 'link') {
      links.push(rule);
      continue;
    }
    const p = parseRule(rule);
    if ('error' in p) {
      skipped.push({ ruleId: rule.id, reason: 'error' });
      continue;
    }
    parsed.push(p);
  }
  // Links run first: a calculation may read the key a link fills.
  for (const rule of links) {
    runLink(rule, input, props, sources, { changed, skipped, needsChoice, touched });
  }
  // Fields a rule writes count as touched for the rules that read them.
  for (const p of order(parsed)) {
    const { rule } = p;
    if (p.sourceNames.some((n) => !sources.some((s) => s.name.toLowerCase() === n.toLowerCase()))) {
      skipped.push({ ruleId: rule.id, reason: 'missing-source' });
      continue;
    }
    if (input.operation === 'update' && input.changedFields) {
      if (!p.reads.some((f) => touched.has(f))) {
        skipped.push({ ruleId: rule.id, reason: 'not-triggered' });
        continue;
      }
    }
    const target = rule.kind === 'calculate' ? input.fields.find((f) => f.name === rule.field) : undefined;
    if (rule.kind === 'calculate') {
      if (!target) {
        skipped.push({ ruleId: rule.id, reason: 'error' });
        continue;
      }
      if (rule.overwrite !== 'always' && !isBlank(props[target.name])) {
        skipped.push({ ruleId: rule.id, reason: 'has-value' });
        continue;
      }
    }
    let value: unknown;
    try {
      value = evaluateExpressionValue(p.ast, {
        fields: refs,
        data,
        rows,
        properties: props,
        geometry: input.geometry,
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.nowMs !== undefined ? { now: input.nowMs } : {}),
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
        ...asOption(rule.kind === 'calculate' ? target : undefined),
      });
    } catch {
      // A constraint that cannot be evaluated fails closed: it takes the
      // rule's severity, so a block rule refuses the edit instead of
      // letting an unchecked value through.
      if (rule.kind === 'constraint') failures.push(failure(rule, 'could not be checked'));
      else skipped.push({ ruleId: rule.id, reason: 'error' });
      continue;
    }
    if (rule.kind === 'calculate' && target) {
      const next = value === undefined ? null : value;
      if (JSON.stringify(props[target.name] ?? null) !== JSON.stringify(next)) {
        props[target.name] = next;
        touched.add(target.name);
        if (!changed.includes(target.name)) changed.push(target.name);
      }
    } else if (rule.kind === 'constraint' && (value === false || value === null || value === undefined)) {
      // Fails closed: an empty result (a field the test reads is blank)
      // counts as a failure. Write the test with is_empty() or
      // coalesce() where a blank is acceptable.
      failures.push(failure(rule));
    }
  }
  return { properties: props, changed, failures, skipped, needsChoice };
}
