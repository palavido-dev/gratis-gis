// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The save side of rule source pins (#1659): which table each rule source
 * resolves to, for the layer's owner AND the person saving, recorded when a
 * layer's rules change.
 */
import { ruleSourceNames, type LayerRule } from '@gratis-gis/shared-types';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { layerRulesChanged, pinFor, pinsForLayer, stampRulePins, type LayerPins, type RulePin } from './layer-rule-pins.js';
import { resolveRuleSourcesDetailed, type SourceLoaderDeps } from './layer-rules-sources.js';

/**
 * The layer data to store. A layer whose rules changed in this save is
 * resolved again, as its owner and as the saver; a name is pinned only when
 * both land on the same item. A name that is ambiguous now keeps the pin it
 * already had while that pin still passes for both. A layer whose rules did
 * not change keeps its pins, and a pin sent by a client is always dropped.
 * With no owner or saver (not resolvable) nothing new is pinned.
 */
export async function savePins(input: {
  deps: SourceLoaderDeps;
  owner: AuthUser | null;
  saver: AuthUser | null;
  prevData: unknown;
  nextData: unknown;
  /** A name that could not be matched to exactly one table both people can read. */
  warn: (name: string) => void;
}): Promise<unknown> {
  const { deps, owner, saver, prevData, nextData } = input;
  const fresh = new Map<string, LayerPins>();
  const layers = (nextData as { layers?: unknown } | null)?.layers;
  if (Array.isArray(layers)) {
    for (const l of layers as Array<{ id?: unknown; rules?: unknown }>) {
      if (typeof l?.id !== 'string' || !Array.isArray(l.rules)) continue;
      const names = ruleSourceNames(l.rules as LayerRule[]);
      if (names.length === 0 || !layerRulesChanged(prevData, nextData, l.id)) continue;
      const was = prevData ? pinsForLayer(prevData, l.id) : {};
      // Built as a map and turned into an object at the end: a rule source name is the user's text, and
      // `__proto__` must not become a property assignment.
      const pins = new Map<string, RulePin>();
      if (owner && saver) {
        const same = owner.id === saver.id;
        const asOwner = await resolveRuleSourcesDetailed(deps, owner, names);
        const asSaver = same ? asOwner : await resolveRuleSourcesDetailed(deps, saver, names);
        // A pin already recorded stays while it still passes for both people:
        // a same-named table made later never moves it. Only a name with no pin,
        // or whose pin no longer passes, is looked up by name.
        const old: LayerPins = Object.fromEntries(
          names.flatMap((n) => {
            const had = pinFor(was, n);
            return had ? [[n.toLowerCase(), had] as [string, RulePin]] : [];
          }),
        );
        const hasOld = Object.keys(old).length > 0;
        const checkedOwner = hasOld ? await resolveRuleSourcesDetailed(deps, owner, names, old) : null;
        const checkedSaver = !hasOld ? null : same ? checkedOwner : await resolveRuleSourcesDetailed(deps, saver, names, old);
        for (const name of names) {
          const key = name.toLowerCase();
          const ko = checkedOwner?.get(name);
          const ks = checkedSaver?.get(name);
          if (pinFor(old, key) && ko?.source && ks?.source && !ko.note && !ks.note) {
            pins.set(key, pinFor(old, key)!);
            continue;
          }
          const a = asOwner.get(name);
          const b = asSaver.get(name);
          if (
            a?.source && b?.source && a.pin && b.pin &&
            a.pin.itemId === b.pin.itemId && a.pin.layerId === b.pin.layerId
          ) {
            pins.set(key, a.pin);
            continue;
          }
          input.warn(name);
        }
      }
      fresh.set(l.id, Object.fromEntries(pins));
    }
  }
  return stampRulePins({ prevData, nextData, fresh });
}
