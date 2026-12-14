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

export type LayerRuleKind = 'calculate' | 'constraint';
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
  /** Expression text. A constraint must be true for the edit to pass. */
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
}

export const MAX_LAYER_RULES = 25;

/** A named source of rows a rule reads: a pick list or table the host holds. */
export interface RuleSource {
  /** The name the expression uses: `layer('Species')`. */
  name: string;
  fields: FieldRef[];
  rows: Array<Record<string, unknown>>;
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
      hasGeometry: false,
      itemId: s.name,
      layerId: s.name,
    };
  };
  return {
    related: (name) => ({ error: `Related table "${name}" is not available to a rule` }),
    layer: (name) => find(name),
  };
}

function providerFor(sources: readonly RuleSource[]): JsDataProvider {
  return {
    rows(source) {
      const s = sources.find((x) => x.name === source.key);
      return (s?.rows ?? []).map(
        (props, i): ExpressionFeature => ({
          kind: 'feature',
          id: String(props.code ?? props.id ?? i),
          properties: props,
          geometry: null,
          fields: s!.fields,
        }),
      );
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
  reason: 'missing-source' | 'error' | 'not-triggered' | 'has-value';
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
}

export interface ApplyRulesResult {
  /** The properties after calculations. The input object is not changed. */
  properties: Record<string, unknown>;
  /** Fields a rule set to a different value. */
  changed: string[];
  failures: RuleFailure[];
  skipped: RuleSkip[];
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

export function applyLayerRules(input: ApplyRulesInput): ApplyRulesResult {
  const sources = input.sources ?? [];
  const refs = fieldRefs(input.fields);
  const data = resolverFor(sources);
  const rows = providerFor(sources);
  const props: Record<string, unknown> = { ...input.properties };
  const changed: string[] = [];
  const failures: RuleFailure[] = [];
  const skipped: RuleSkip[] = [];
  const touched = new Set(input.changedFields ?? []);
  const parsed: Parsed[] = [];
  for (const rule of input.rules) {
    if (rule.enabled === false) continue;
    const trig = rule.trigger;
    if (trig !== 'both' && trig !== input.operation) {
      skipped.push({ ruleId: rule.id, reason: 'not-triggered' });
      continue;
    }
    const p = parseRule(rule);
    if ('error' in p) {
      skipped.push({ ruleId: rule.id, reason: 'error' });
      continue;
    }
    parsed.push(p);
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
  return { properties: props, changed, failures, skipped };
}
