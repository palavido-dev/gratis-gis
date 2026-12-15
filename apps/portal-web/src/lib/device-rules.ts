// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Runs a layer's calculation and check rules on the device when a record
 * is saved, from the pick lists the device holds. The server runs the same
 * rules on every write and has the last word; this lets a collector see
 * the result, and be refused by a check, with no signal.
 */
import {
  applyLayerRules,
  pickListRuleRow,
  ruleSourceNames,
  type FeatureField,
  type LayerRule,
  type PickListData,
  type RuleSource,
} from '@gratis-gis/shared-types';

/** Enabled calculation and check rules. Link rules have their own path (link-rules.ts). */
export function deviceRulesOf(rules: readonly LayerRule[] | undefined): LayerRule[] {
  return (rules ?? []).filter((r) => r.kind !== 'link' && r.enabled !== false);
}

/**
 * The key a device caches a rule's pick list under: the layer and the name the
 * rule uses. Two layers may use one name for different lists, so the name alone
 * is not enough.
 */
export function ruleListKey(dataLayerId: string, layerKey: string, name: string): string {
  return `${dataLayerId}|${layerKey}|${name.toLowerCase()}`;
}

/**
 * Move a rule key to the list that now owns it. `rows` are the cached lists with
 * the keys each serves; the answer is the rows whose keys change, by item id.
 * `ownerId` null means the server found no pick list for the key, so no row keeps it.
 */
export function reassignRuleKey(
  rows: ReadonlyArray<{ pickListItemId: string; ruleKeys: readonly string[] }>,
  key: string,
  ownerId: string | null,
): Map<string, string[]> {
  const changed = new Map<string, string[]>();
  for (const row of rows) {
    const has = row.ruleKeys.includes(key);
    if (row.pickListItemId === ownerId) {
      if (!has) changed.set(row.pickListItemId, [...row.ruleKeys, key]);
    } else if (has) {
      changed.set(row.pickListItemId, row.ruleKeys.filter((k) => k !== key));
    }
  }
  return changed;
}

/** Pick list titles the rules read (`layer('Species')`). */
export function pickListNamesFor(rules: readonly LayerRule[] | undefined): string[] {
  return ruleSourceNames(deviceRulesOf(rules));
}

/** A pick list held on the device, with the title a rule names it by. */
export interface TitledPickList {
  title: string;
  data: PickListData;
}

/** A pick list as a rule source, built like the server builds it. */
export function ruleSourceFromPickList(list: TitledPickList): RuleSource {
  const columns = list.data.columns ?? [];
  const keys = new Set<string>(['code', 'label', 'description', ...columns.map((c) => c.key)]);
  return {
    name: list.title,
    fields: [...keys].map((k) => ({ name: k, type: 'string' as const })),
    rows: (list.data.entries ?? []).map((e) => pickListRuleRow(e, columns)),
  };
}

/**
 * Pick lists whose title matches a name a rule reads. A title shared by two
 * lists is left out, since guessing wrong would fill the wrong value.
 */
export function pickListsNamed(
  names: readonly string[],
  lists: ReadonlyArray<TitledPickList>,
): RuleSource[] {
  const out: RuleSource[] = [];
  for (const name of names) {
    const hits = lists.filter((l) => l.title.toLowerCase() === name.toLowerCase());
    if (hits.length === 1) out.push({ ...ruleSourceFromPickList(hits[0]!), name });
  }
  return out;
}

export interface DeviceRulesResult {
  properties: Record<string, unknown>;
  /** Checks that refuse the save, in plain words. */
  blocked: string[];
  /** Checks that only warn. */
  warnings: string[];
}

/** Apply the calculation and check rules to a record about to be saved. */
export function runDeviceRules(args: {
  rules: readonly LayerRule[] | undefined;
  fields: readonly FeatureField[];
  /** The layer's parent link column; rules may read it. */
  parentKeyColumn?: string;
  /** The org's zone for today() and the like; see ruleTimeZoneFor. */
  timeZone?: string;
  properties: Record<string, unknown>;
  operation: 'create' | 'update';
  /** Fields the edit touched, on an update. */
  changedFields?: readonly string[];
  sources: readonly RuleSource[];
}): DeviceRulesResult {
  const rules = deviceRulesOf(args.rules);
  if (rules.length === 0) return { properties: args.properties, blocked: [], warnings: [] };
  const res = applyLayerRules({
    rules,
    fields: args.fields,
    ...(args.parentKeyColumn ? { parentKeyColumn: args.parentKeyColumn } : {}),
    ...(args.timeZone ? { timeZone: args.timeZone } : {}),
    properties: args.properties,
    operation: args.operation,
    ...(args.changedFields ? { changedFields: args.changedFields } : {}),
    sources: args.sources,
  });
  return {
    properties: res.properties,
    blocked: res.failures.filter((f) => f.severity === 'block').map((f) => f.message),
    warnings: res.failures.filter((f) => f.severity === 'warn').map((f) => f.message),
  };
}

/**
 * The record with the values the calculation rules fill in right now, for
 * showing in the form as the person types. Returns the same object when
 * nothing changes. Checks are not run here; the save runs them.
 */
export function liveFill(args: {
  rules: readonly LayerRule[] | undefined;
  fields: readonly FeatureField[];
  parentKeyColumn?: string;
  timeZone?: string;
  record: Record<string, unknown>;
  sources: readonly RuleSource[];
  /**
   * What this function last wrote into each field, kept by the caller between
   * calls (updated here). A field that still holds that value was filled by a
   * rule and not typed by the person, so it is recalculated when the inputs
   * change. A field the person typed over is left alone.
   */
  lastWritten?: Record<string, unknown>;
}): Record<string, unknown> {
  const targets = new Set(
    deviceRulesOf(args.rules)
      .filter((r) => r.kind === 'calculate' && r.field)
      .map((r) => r.field!),
  );
  if (targets.size === 0) return args.record;
  const written = args.lastWritten ?? {};
  // Treat a value the rule itself wrote as blank, so a changed pick refills it.
  const input: Record<string, unknown> = { ...args.record };
  for (const k of targets) {
    if (k in written && JSON.stringify(input[k]) === JSON.stringify(written[k])) delete input[k];
  }
  const res = runDeviceRules({
    rules: (args.rules ?? []).filter((r) => r.kind === 'calculate'),
    fields: args.fields,
    ...(args.parentKeyColumn ? { parentKeyColumn: args.parentKeyColumn } : {}),
    ...(args.timeZone ? { timeZone: args.timeZone } : {}),
    properties: input,
    operation: 'create',
    sources: args.sources,
  });
  let out: Record<string, unknown> | null = null;
  for (const k of targets) {
    const was = args.record[k];
    const now = res.properties[k];
    if (JSON.stringify(now) !== JSON.stringify(was)) {
      out ??= { ...args.record };
      if (now === undefined) delete out[k];
      else out[k] = now;
    }
    if (now !== undefined && JSON.stringify(now) !== JSON.stringify(was)) written[k] = now;
    else if (now === undefined && k in written) delete written[k];
  }
  return out ?? args.record;
}
