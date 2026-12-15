// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  applyLayerRules,
  pickListRuleRow,
  validateLayerRules,
  type FeatureField,
  type LayerRule,
  type PickListColumn,
  type PickListEntry,
  type RuleSource,
} from '@gratis-gis/shared-types';

/** The pick list parts the wizard reads. */
export interface WizardPickList {
  title: string;
  entries: PickListEntry[];
  columns: PickListColumn[];
}

/** Columns a rule can read from a pick list: the built-in ones, then the extras. */
export function pickListColumnChoices(list: WizardPickList): Array<{ key: string; label: string }> {
  return [
    { key: 'code', label: 'Code' },
    { key: 'label', label: 'Label' },
    ...list.columns.map((c) => ({ key: c.key, label: c.label || c.key })),
  ];
}

/** The source a rule reads, built the same way the server and devices build it. */
export function pickListSource(list: WizardPickList): RuleSource {
  const keys = ['code', 'label', 'description', ...list.columns.map((c) => c.key)];
  return {
    name: list.title,
    fields: [...new Set(keys)].map((k) => ({ name: k, type: 'string' as const })),
    rows: list.entries.map((e) => pickListRuleRow(e, list.columns)),
  };
}

/** A name is safe inside a quoted rule string only without quotes or backslashes. */
export function isQuotable(s: string): boolean {
  return s.length > 0 && !s.includes("'") && !s.includes('\\') && !s.includes('{') && !s.includes('}');
}

export interface FillRuleDraft {
  /** The field the rule fills. */
  field: string;
  /** The field on this layer the person picks from. */
  matchField: string;
  listTitle: string;
  /** The pick list column compared with `matchField`. */
  keyColumn: string;
  /** The pick list column copied into `field`. */
  resultColumn: string;
  /** Fill only when empty, or recalculate every time. */
  always: boolean;
}

/** Turn a filled-in form into a calculate rule. Null when a name cannot be quoted. */
export function buildFillRule(d: FillRuleDraft, id: string): LayerRule | null {
  for (const s of [d.listTitle, d.keyColumn, d.resultColumn]) if (!isQuotable(s)) return null;
  if (!isQuotable(d.matchField)) return null;
  return {
    id,
    name: `Fill ${d.field} from ${d.listTitle}`,
    kind: 'calculate',
    field: d.field,
    trigger: 'both',
    expression: `lookup(layer('${d.listTitle}'), '${d.keyColumn}', {{${d.matchField}}}, '${d.resultColumn}')`,
    overwrite: d.always ? 'always' : 'empty',
    enabled: true,
  };
}

/** A short plain-words line for any rule. */
export function describeRule(r: LayerRule): string {
  if (r.kind === 'constraint') return r.message?.trim() || r.name || 'Check';
  if (r.kind === 'link') return `Link ${r.field ?? ''} to the ${r.source ?? ''} it sits in`;
  return r.name || `Fill ${r.field ?? ''}`;
}

export interface TryResult {
  ok: boolean;
  /** Problems in plain words, empty when ok. */
  problems: string[];
  /** What the rule would write, by field. */
  filled: Record<string, unknown>;
  skipped: boolean;
}

/** Run one rule against sample values, the way a save would. */
export function tryRule(
  rule: LayerRule,
  fields: readonly FeatureField[],
  source: RuleSource | null,
  sample: Record<string, unknown>,
): TryResult {
  const sources = source ? [source] : [];
  const issues = validateLayerRules([rule], fields, sources);
  if (issues.length) return { ok: false, problems: issues.map((i) => i.message), filled: {}, skipped: false };
  const out = applyLayerRules({
    rules: [{ ...rule, enabled: true, overwrite: 'always' }],
    fields,
    properties: sample,
    operation: 'create',
    sources,
  });
  const filled: Record<string, unknown> = {};
  for (const k of out.changed) filled[k] = out.properties[k];
  const problems = out.failures.map((f) => f.message);
  return { ok: problems.length === 0, problems, filled, skipped: out.skipped.length > 0 && out.changed.length === 0 };
}
