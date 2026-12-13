// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * What an anonymous reader of a public layer is not given: the ids of
 * the people who created and last edited each feature.
 *
 * Every feature read carries `_created_by` and `_edited_by`, the
 * portal user ids of the editors. A signed-in reader may need them (the
 * attribute table resolves them to names); a visitor who is not signed
 * in cannot resolve them and has no business holding a stable id for
 * each person who edits a public layer. Every anonymous read path
 * strips them through here, so there is one list and one rule.
 *
 * The strip is by shape: a feature (anything with `properties`), a
 * collection (`features`), a search result list (`results`), or an
 * array of any of those. Other values pass through untouched. Inputs
 * are not mutated; a changed feature is copied.
 */

/** The feature properties an anonymous read leaves out. */
export const ANONYMOUS_STRIPPED_PROPERTIES = ['_created_by', '_edited_by'] as const;

function stripProperties(properties: Record<string, unknown>): Record<string, unknown> {
  let touched = false;
  for (const k of ANONYMOUS_STRIPPED_PROPERTIES) if (k in properties) touched = true;
  if (!touched) return properties;
  const out: Record<string, unknown> = { ...properties };
  for (const k of ANONYMOUS_STRIPPED_PROPERTIES) delete out[k];
  return out;
}

export function stripUserIds<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => stripUserIds(v)) as unknown as T;
  }
  if (value === null || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  const set = (k: string, v: unknown) => {
    out ??= { ...obj };
    out[k] = v;
  };
  const props = obj.properties;
  if (props !== null && typeof props === 'object' && !Array.isArray(props)) {
    const stripped = stripProperties(props as Record<string, unknown>);
    if (stripped !== props) set('properties', stripped);
  }
  for (const key of ['features', 'results'] as const) {
    if (Array.isArray(obj[key])) set(key, (obj[key] as unknown[]).map((v) => stripUserIds(v)));
  }
  return (out ?? obj) as T;
}

/** Batches of features, as the streaming reads yield them. */
export async function* stripUserIdBatches<F>(source: AsyncIterable<F[]>): AsyncGenerator<F[]> {
  for await (const batch of source) yield stripUserIds(batch);
}
