// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A layer's rules read their sources as the layer's owner. The new owner
 * of a reassigned layer did not write the rules, so the server marks the
 * layer (`data.rulesPausedByReassign`) and its rules read no sources
 * until the owner saves the layer. The flag is server state: whatever a
 * client sends for it is discarded.
 */
export const RULES_PAUSED_BY_REASSIGN = 'rulesPausedByReassign';

type Data = Record<string, unknown>;

function asData(v: unknown): Data {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Data) : {};
}

/** True while the layer's rules are waiting for the owner to save it. */
export function rulesPausedByReassign(data: unknown): boolean {
  return asData(data)[RULES_PAUSED_BY_REASSIGN] === true;
}

/** The data to store when a layer changes hands. */
export function pauseRulesOnReassign(data: unknown): Data {
  return { ...asData(data), [RULES_PAUSED_BY_REASSIGN]: true };
}

/**
 * The data to store when `editorId` saves a layer owned by `ownerId`.
 * The owner saving approves the rules; anyone else keeps the flag as it was.
 */
export function carryRulesPause(input: {
  ownerId: string;
  editorId: string;
  prevData: unknown;
  nextData: unknown;
}): Data {
  const next: Data = { ...asData(input.nextData) };
  delete next[RULES_PAUSED_BY_REASSIGN];
  if (input.editorId !== input.ownerId && rulesPausedByReassign(input.prevData)) {
    next[RULES_PAUSED_BY_REASSIGN] = true;
  }
  return next;
}
