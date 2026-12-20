// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who last changed a data layer's rules.
 *
 * A layer's rules read their source layers and pick lists as the layer's
 * owner. Ownership can change hands, so the server records who last
 * changed the rules (`data.rulesSetBy`) and a rule may use a source only
 * when that person, as well as the owner, can see all of it. The field is
 * server state: whatever a client sends for it is discarded.
 */
export const RULES_SET_BY = 'rulesSetBy';

type Data = Record<string, unknown>;

function asData(v: unknown): Data {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Data) : {};
}

/** The person recorded as having last changed the rules, or null when none is. */
export function rulesSetBy(data: unknown): string | null {
  const v = asData(data)[RULES_SET_BY];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function rulesOf(data: unknown): string {
  const layers = asData(data).layers;
  if (!Array.isArray(layers)) return '[]';
  return JSON.stringify(
    layers.map((l) => {
      const r = asData(l).rules;
      return [asData(l).id ?? null, Array.isArray(r) ? r : []];
    }),
  );
}

/**
 * The layer data to store after `editorId` writes `nextData` over
 * `prevData` (`prevData` null on create). Whoever changes the rules
 * becomes their author; a save that leaves them alone keeps the
 * previous author.
 */
export function stampRulesSetBy(input: {
  editorId: string;
  prevData: unknown;
  nextData: unknown;
}): Data {
  const next: Data = { ...asData(input.nextData) };
  delete next[RULES_SET_BY];
  if (input.prevData === null || rulesOf(input.prevData) !== rulesOf(next)) {
    next[RULES_SET_BY] = input.editorId;
    return next;
  }
  const was = rulesSetBy(input.prevData);
  if (was) next[RULES_SET_BY] = was;
  return next;
}

/**
 * The data to store when a layer changes hands. A layer with no record is
 * credited to the previous owner, so the new owner does not inherit rules
 * the previous owner wrote as their own.
 */
export function rulesSetByOnReassign(data: unknown, prevOwnerId: string): Data {
  const d = { ...asData(data) };
  if (!rulesSetBy(d)) d[RULES_SET_BY] = prevOwnerId;
  return d;
}

/** True when any layer in the data has a rule. */
export function layerDataHasRules(data: unknown): boolean {
  const layers = asData(data).layers;
  return Array.isArray(layers) && layers.some((l) => Array.isArray(asData(l).rules) && (asData(l).rules as unknown[]).length > 0);
}

/** The data with any client-sent record of the rules author removed (same object when there is none). */
export function withoutRulesSetBy<T>(data: T): T {
  const d = asData(data);
  if (!(RULES_SET_BY in d)) return data;
  const next = { ...d };
  delete next[RULES_SET_BY];
  return next as T;
}
