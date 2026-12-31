// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Layer rules on the write path. Every writer (interactive create,
 * edit, form submission, bulk import, FeatureServer applyEdits) reaches
 * `validateAll` in features.service, and that calls this once per row.
 *
 * The server recomputes on every write and its answer is the one
 * stored, whatever the device sent: the device result is for usability,
 * the server's is for the record. Design: plan/attribute-rules-design.md.
 */
import { UnprocessableEntityException } from '@nestjs/common';
import {
  applyLayerRules,
  ruleReadsFields,
  ruleSourceNames,
  type FeatureField,
  type LayerRule,
  type RuleChoice,
  type RuleFailure,
  type RuleSource,
} from '@gratis-gis/shared-types';

export const RULE_ERROR_CODES = { constraint: 'RULE_CONSTRAINT', needsChoice: 'RULE_NEEDS_CHOICE' } as const;

export interface WriteRulesArgs {
  rules: readonly LayerRule[];
  fields: readonly FeatureField[];
  /** The layer's parent link column: rules may read it though it is not a declared field. */
  parentKeyColumn?: string;
  sources: readonly RuleSource[];
  mode: 'create' | 'patch';
  /** The properties being written (the patch, on an edit). */
  properties: Record<string, unknown>;
  /** On an edit: the stored properties the patch is merged over. */
  existing?: Record<string, unknown> | undefined;
  geometry?: unknown;
  /** On an edit: did the request change the shape. */
  geometryChanged?: boolean;
  nowMs?: number;
  timeZone?: string;
  /**
   * Fields the write cannot leave empty (the parent key, required
   * fields). A link rule that found no single parent for one of these
   * answers 422 `RULE_NEEDS_CHOICE` with the candidates, so the form can
   * ask, instead of a bare "required" error with no way out.
   */
  requiredFields?: ReadonlySet<string>;
  /** Prefix for an error naming the row in a batch ("Row 4: "). */
  rowLabel?: string;
}

export interface WriteRulesResult {
  properties: Record<string, unknown>;
  /** Warn-severity constraints that failed: the write goes ahead. */
  warnings: RuleFailure[];
  /** Link rules that found zero or several parents. The write goes ahead
   *  with the key empty; the layer's own required-key check decides. */
  needsChoice: RuleChoice[];
}

/**
 * Run a layer's rules for one write. Returns the properties to
 * validate and persist. A block-severity constraint that fails throws
 * 422 `RULE_CONSTRAINT` with the rule's message.
 */
export function applyRulesToWrite(a: WriteRulesArgs): WriteRulesResult {
  if (a.rules.length === 0) {
    return { properties: a.properties, warnings: [], needsChoice: [] };
  }
  const patch = a.mode === 'patch';
  const merged = patch ? { ...(a.existing ?? {}), ...a.properties } : { ...a.properties };
  const result = applyLayerRules({
    rules: a.rules,
    fields: a.fields,
    ...(a.parentKeyColumn ? { parentKeyColumn: a.parentKeyColumn } : {}),
    sources: a.sources,
    properties: merged,
    operation: patch ? 'update' : 'create',
    ...(patch ? { changedFields: Object.keys(a.properties) } : {}),
    ...(a.geometry !== undefined ? { geometry: a.geometry } : {}),
    ...(patch ? { geometryChanged: a.geometryChanged === true } : {}),
    ...(a.nowMs !== undefined ? { nowMs: a.nowMs } : {}),
    ...(a.timeZone ? { timeZone: a.timeZone } : {}),
  });
  // A constraint whose source table is not there cannot be checked. The
  // engine skips it (a device with no cached list must not guess), but the
  // server is the record: it fails closed, like a constraint that errors.
  // Only when the rule would have run: on create, or on an edit that
  // touches a field it reads.
  const touched = new Set<string>([...Object.keys(a.properties), ...result.changed]);
  const unchecked: RuleFailure[] = result.skipped
    .filter((s) => s.reason === 'missing-source')
    .flatMap((s) => {
      const rule = a.rules.find((r) => r.id === s.ruleId);
      if (!rule || rule.kind !== 'constraint') return [];
      if (patch && !ruleReadsFields(rule).some((f) => touched.has(f))) return [];
      const have = new Set(a.sources.map((x) => x.name.toLowerCase()));
      const missing = ruleSourceNames([rule]).filter((n) => !have.has(n.toLowerCase()));
      const named = missing.length > 0 ? `"${missing.join('", "')}"` : 'a table it reads';
      const message = rule.message?.trim() || 'This value is not allowed';
      return [{
        ruleId: rule.id,
        message: `${message} (the rule could not be checked: ${named} could not be found, more than one item has that name, or the layer's owner and the person who last changed its rules cannot both read all of it. The layer's owner can open the rules and save them again to fix this)`,
        severity: rule.severity ?? 'block',
      } as RuleFailure];
    });
  const failures = [...result.failures, ...unchecked];
  const blocking = failures.filter((f) => f.severity === 'block');
  if (blocking.length > 0) {
    const first = blocking[0]!;
    throw new UnprocessableEntityException({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: RULE_ERROR_CODES.constraint,
      ruleId: first.ruleId,
      message: (a.rowLabel ?? '') + blocking.map((f) => f.message).join('; '),
    });
  }
  // Only what a rule changed is added to the write. On an edit the
  // untouched stored values stay out of the patch.
  const out = { ...a.properties };
  for (const field of result.changed) out[field] = result.properties[field];
  const stuck = result.needsChoice.filter((c) => {
    if (!a.requiredFields?.has(c.field)) return false;
    const now = Object.prototype.hasOwnProperty.call(out, c.field) ? out[c.field] : a.existing?.[c.field];
    return now === undefined || now === null || now === '';
  });
  if (stuck.length > 0) {
    throw new UnprocessableEntityException({
      statusCode: 422,
      error: 'Unprocessable Entity',
      code: RULE_ERROR_CODES.needsChoice,
      message:
        (a.rowLabel ?? '') +
        'No single match was found for ' + stuck.map((c) => c.field).join(', ') + '. Choose one.',
      needsChoice: stuck,
    });
  }
  return {
    properties: out,
    warnings: failures.filter((f) => f.severity === 'warn'),
    needsChoice: result.needsChoice,
  };
}

/** The message of a rule refusal thrown by applyRulesToWrite, for a row-by-row report. */
export function describeRuleRefusal(err: UnprocessableEntityException): string {
  const body = err.getResponse();
  if (body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string') {
    return (body as { message: string }).message;
  }
  return 'A rule on this layer refused the value.';
}
