// SPDX-License-Identifier: AGPL-3.0-or-later
import { withoutServerOwnedKeys } from '@gratis-gis/form-schema';
import type { MapRules } from './map-answer-write';

/**
 * Whether the person saving may read this feature, by the same access every read uses (own rows, area limit, boundary).
 * A missing item, layer or feature and a feature that is not theirs to see both give false: nothing here ever tells a
 * saver which of the two it was. Any other failure (a database timeout, say) is not an answer: it throws, and the pick
 * is left unmarked.
 */
export type PickReader = (itemId: string, layerKey: string, featureId: string) => Promise<boolean>;

/** The most distinct features looked up for one save. A pick past that is left unmarked, so one request stays cheap. */
export const MAX_PICK_LOOKUPS = 100;

type Props = Record<string, unknown>;

const isObject = (v: unknown): v is Props => typeof v === 'object' && v !== null && !Array.isArray(v);

function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) =>
    isObject(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : val,
  );
}

const unmarked = (v: Props): Props => Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'unavailable'));

interface Pick {
  itemId: string;
  layerKey: string;
  featureId: string;
}

function asPick(v: unknown): Pick | null {
  if (!isObject(v)) return null;
  const { itemId, layerKey, featureId } = v;
  if (typeof itemId !== 'string' || typeof layerKey !== 'string' || typeof featureId !== 'string') return null;
  return { itemId, layerKey, featureId };
}

/**
 * The properties of one write with each picked feature the saver cannot read marked `unavailable: true`, and a mark
 * removed where they can. The record is never refused for it: a feature deleted or hidden since someone picked it (a
 * form filled in offline, then sent) keeps its answer, and a saved answer that is not changed is left exactly as it
 * was, so a record stays editable after its feature goes away. Returns the same object when nothing changes.
 *
 * `existing` is the record's stored properties on an update. A pick that equals the stored one (ignoring the mark) keeps
 * the stored mark and is not looked up again.
 */
export async function markPickedFeatures(
  rules: MapRules,
  properties: Props | undefined,
  existing: Props | undefined,
  canRead: PickReader,
  lookups: Map<string, Promise<boolean | undefined>> = new Map(),
): Promise<Props | undefined> {
  if (properties === undefined) return properties;
  const picks: Array<[string, 'pick-feature']> = [];
  for (const [id, type] of rules.types) if (type === 'pick-feature') picks.push([id, type]);
  const repeatPicks: Array<[string, string[]]> = [];
  for (const [group, kids] of rules.repeats) {
    const ids = [...kids].filter(([, t]) => t === 'pick-feature').map(([k]) => k);
    if (ids.length > 0) repeatPicks.push([group, ids]);
  }
  if (picks.length === 0 && repeatPicks.length === 0) return properties;

  /** True or false when the lookup answered; undefined when it could not (an error, or past the cap): no mark then. */
  const look = (p: Pick): Promise<boolean | undefined> => {
    const key = `${p.itemId}\u0000${p.layerKey}\u0000${p.featureId}`;
    const hit = lookups.get(key);
    if (hit) return hit;
    if (lookups.size >= MAX_PICK_LOOKUPS) return Promise.resolve(undefined);
    const made = canRead(p.itemId, p.layerKey, p.featureId).then(
      (ok): boolean | undefined => ok,
      () => undefined,
    );
    lookups.set(key, made);
    return made;
  };

  /** The answer with its mark set to what it should be, or the same value when there is nothing to change. */
  const mark = async (value: unknown, stored: unknown): Promise<unknown> => {
    const pick = asPick(value);
    if (pick === null || !isObject(value)) return value;
    // Not changed from what the record holds: the stored mark stands, and nothing is looked up.
    if (isObject(stored) && canonical(withoutServerOwnedKeys('pick-feature', stored)) === canonical(withoutServerOwnedKeys('pick-feature', value))) {
      const had = stored.unavailable === true;
      if ((value.unavailable === true) === had) return value;
      const rest = unmarked(value);
      return had ? { ...rest, unavailable: true } : rest;
    }
    const readable = await look(pick);
    // The lookup could not answer: the answer stays as it is, with no mark. A mark is only ever set on a "no", so a
    // valid pick is never marked for good by a timeout or a busy request; labels use the reader's own access either way.
    if (readable === undefined) return unmarked(value);
    const marked = value.unavailable === true;
    if (readable && !marked) return value;
    if (!readable && marked) return value;
    const rest = unmarked(value);
    return readable ? rest : { ...rest, unavailable: true };
  };

  let out: Props | undefined;
  const set = (key: string, value: unknown): void => {
    out ??= { ...properties };
    out[key] = value;
  };
  for (const [id] of picks) {
    if (!(id in properties) || properties[id] === null || properties[id] === undefined) continue;
    const next = await mark(properties[id], existing?.[id]);
    if (next !== properties[id]) set(id, next);
  }
  for (const [group, ids] of repeatPicks) {
    const entries = properties[group];
    if (!Array.isArray(entries)) continue;
    const stored = Array.isArray(existing?.[group]) ? (existing![group] as unknown[]) : [];
    let changed = false;
    const next: unknown[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (!isObject(e)) {
        next.push(e);
        continue;
      }
      const storedEntry = isObject(stored[i]) ? (stored[i] as Props) : undefined;
      let copy: Props | undefined;
      for (const id of ids) {
        if (!(id in e) || e[id] === null || e[id] === undefined) continue;
        const v = await mark(e[id], storedEntry?.[id]);
        if (v !== e[id]) {
          copy ??= { ...e };
          copy[id] = v;
        }
      }
      if (copy) changed = true;
      next.push(copy ?? e);
    }
    if (changed) set(group, next);
  }
  return out ?? properties;
}

/** The same for each row of a batch (one lookup per distinct feature across all of them). */
export async function markPickedFeaturesBatch(
  rules: MapRules,
  rows: ReadonlyArray<Props | undefined>,
  canRead: PickReader,
): Promise<Array<Props | undefined>> {
  const lookups = new Map<string, Promise<boolean | undefined>>();
  const out: Array<Props | undefined> = [];
  for (const r of rows) out.push(await markPickedFeatures(rules, r, undefined, canRead, lookups));
  return out;
}
