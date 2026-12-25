// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which table a layer's rule read, recorded when the rules were saved (#1659).
 *
 * A rule names its source ("Species"); without a record, a same-named list or
 * layer made later could change what the rule reads, or make the name
 * ambiguous and stop writes. The server records the item (and the sublayer,
 * for a data layer) each name resolved to, for the layer's owner AND the
 * person who saved the rules, and every read looks that item up again by id
 * with the same visibility checks. The record is server state: whatever a
 * client sends for it is discarded.
 *
 * Stored on the layer item's data as `ruleSources`, keyed by layer id, then by
 * the lower-cased source name.
 */
import { ruleSourceNames, type LayerRule } from '@gratis-gis/shared-types';

export const RULE_PINS_KEY = 'ruleSources';

export interface RulePin {
  itemId: string;
  kind: 'data_layer' | 'pick_list';
  /** The sublayer, for a data layer. */
  layerId?: string;
}

/** Pins of one layer, by lower-cased source name. */
export type LayerPins = Record<string, RulePin>;

type Data = Record<string, unknown>;

function asData(v: unknown): Data {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Data) : {};
}

/** The pin when it names an item and a kind (and a sublayer for a data layer), else null. */
export function validPin(v: unknown): RulePin | null {
  const p = asData(v);
  if (typeof p.itemId !== 'string' || p.itemId.length === 0) return null;
  if (p.kind !== 'data_layer' && p.kind !== 'pick_list') return null;
  if (p.kind === 'data_layer' && (typeof p.layerId !== 'string' || p.layerId.length === 0)) return null;
  return {
    itemId: p.itemId,
    kind: p.kind,
    ...(p.kind === 'data_layer' ? { layerId: p.layerId as string } : {}),
  };
}

/**
 * The pin recorded for a source name, or undefined. Only the object's own entries count: a source called
 * "constructor" or "__proto__" must not find a built-in property, which would be taken for a pin, and a pin
 * that does not name an item and a kind is no pin. A missing id or kind in a database filter means "no filter",
 * so a pin without them must never reach one.
 */
export function pinFor(pins: LayerPins | undefined, name: string): RulePin | undefined {
  if (!pins) return undefined;
  const key = name.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(pins, key)) return undefined;
  return validPin(pins[key]) ?? undefined;
}

/** The recorded pins of one layer; anything malformed is ignored. */
export function pinsForLayer(data: unknown, layerId: string): LayerPins {
  const all = asData(asData(data)[RULE_PINS_KEY]);
  const mine = asData(all[layerId]);
  const out: Array<[string, RulePin]> = [];
  for (const [name, v] of Object.entries(mine)) {
    const pin = validPin(v);
    if (pin) out.push([name.toLowerCase(), pin]);
  }
  return Object.fromEntries(out);
}

/** The data with any client-sent pins removed (same object when there are none). */
export function withoutRulePins<T>(data: T): T {
  const d = asData(data);
  if (!(RULE_PINS_KEY in d)) return data;
  const next = { ...d };
  delete next[RULE_PINS_KEY];
  return next as T;
}

function layersOf(data: unknown): Array<{ id: string; rules: LayerRule[] }> {
  const layers = asData(data).layers;
  if (!Array.isArray(layers)) return [];
  const out: Array<{ id: string; rules: LayerRule[] }> = [];
  for (const l of layers) {
    const d = asData(l);
    if (typeof d.id !== 'string') continue;
    out.push({ id: d.id, rules: Array.isArray(d.rules) ? (d.rules as LayerRule[]) : [] });
  }
  return out;
}

/** True when the layer's rules differ between the two versions of the data. */
export function layerRulesChanged(prevData: unknown, nextData: unknown, layerId: string): boolean {
  const rulesOf = (d: unknown): string =>
    JSON.stringify(layersOf(d).find((l) => l.id === layerId)?.rules ?? []);
  return rulesOf(prevData) !== rulesOf(nextData);
}

/**
 * The layer data to store. Whatever `nextData` carries for the pins is
 * dropped. A layer in `fresh` takes those pins (the server resolved them
 * just now); any other layer keeps the pins it had, limited to the names its
 * rules still read. Layers that no longer exist or have no rules keep none.
 */
export function stampRulePins(input: {
  prevData: unknown;
  nextData: unknown;
  fresh: ReadonlyMap<string, LayerPins>;
}): Data {
  const next: Data = { ...asData(input.nextData) };
  delete next[RULE_PINS_KEY];
  // Names and layer ids come from the saved rules and layers, so they are never used as a property name on an
  // object being built (`__proto__` would change its prototype). Entries are collected as pairs and turned into
  // objects with `Object.fromEntries`, which defines each key as an own property.
  const out: Array<[string, LayerPins]> = [];
  for (const layer of layersOf(next)) {
    const names = new Set(ruleSourceNames(layer.rules).map((n) => n.toLowerCase()));
    if (names.size === 0) continue;
    const source = input.fresh.get(layer.id) ?? pinsForLayer(input.prevData, layer.id);
    const kept = Object.entries(source).filter(([name]) => names.has(name));
    if (kept.length > 0) out.push([layer.id, Object.fromEntries(kept)]);
  }
  if (out.length > 0) next[RULE_PINS_KEY] = Object.fromEntries(out);
  return next;
}
