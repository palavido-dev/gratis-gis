// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PickListData, RuleSource } from '@gratis-gis/shared-types';
import { reassignRuleKey, ruleListKey, ruleSourceFromPickList } from './device-rules';
import { listRulePickListsForDeployment, putPickList, setRuleKeyOwner } from './offline-store';

/** Longest a save waits on the network for a pick list before using the copy the device holds. */
export const RULE_LIST_FETCH_TIMEOUT_MS = 2000;

/**
 * The pick lists a layer's rules read, as rule sources. Online the server says
 * which list each name means (resolved as the layer's owner), and each list is
 * fetched with a short cap so a save never hangs on weak signal. A slow or failed
 * fetch falls back to the copy cached at download time, kept per layer and name.
 * A fresh copy is written back. A list deleted since the download stays cached
 * until the next download, so it can still be used; the server decides at sync.
 * A name with no list gives no source, so the rule that reads it is skipped on
 * the device and the server applies it at sync.
 */
export async function loadRuleSources(args: {
  names: readonly string[];
  online: boolean;
  dataCollectionId: string;
  /** The layer's data layer item and sublayer key. */
  dataLayerId: string;
  layerKey: string;
}): Promise<RuleSource[]> {
  if (args.names.length === 0) return [];
  const keyOf = (name: string) => ruleListKey(args.dataLayerId, args.layerKey, name);
  const byKey = new Map<string, PickListData>();
  const cachedKeys = new Map<string, string[]>(); // item id -> every key it serves
  try {
    for (const l of await listRulePickListsForDeployment(args.dataCollectionId)) {
      cachedKeys.set(l.pickListItemId, l.ruleKeys);
      for (const k of l.ruleKeys) byKey.set(k, l.data);
    }
  } catch {
    // No cache: fall through to the network.
  }
  if (args.online) {
    try {
      const idsRes = await fetch(`/api/portal/items/${args.dataLayerId}/rule-lists?layer=${encodeURIComponent(args.layerKey)}`, {
        signal: AbortSignal.timeout(RULE_LIST_FETCH_TIMEOUT_MS),
      });
      if (idsRes.ok) {
        const { lists } = (await idsRes.json()) as { lists?: Record<string, Record<string, string | null>> };
        const byName = lists?.[args.layerKey] ?? {};
        for (const name of args.names) {
          const id = byName[name];
          if (!id) {
            // The server found no pick list for this name: never use a cached guess,
            // here or offline later.
            byKey.delete(keyOf(name));
            void setRuleKeyOwner(args.dataCollectionId, keyOf(name), null, reassignRuleKey).catch(() => undefined);
            continue;
          }
          const item = await fetch(`/api/portal/items/${id}`, { signal: AbortSignal.timeout(RULE_LIST_FETCH_TIMEOUT_MS) });
          if (!item.ok) {
            // No access to the list (or it is gone): skip the rule and do not keep a copy of it.
            if (item.status === 403 || item.status === 404) {
              byKey.delete(keyOf(name));
              void setRuleKeyOwner(args.dataCollectionId, keyOf(name), null, reassignRuleKey).catch(() => undefined);
            }
            continue;
          }
          const body = (await item.json()) as { data?: PickListData };
          if (body.data) {
            byKey.set(keyOf(name), body.data);
            const keys = [...new Set([...(cachedKeys.get(id) ?? []), keyOf(name)])];
            // Write the list, then take the key off any other row (a remap), so the
            // old list cannot come back offline.
            void putPickList({
              dataCollectionId: args.dataCollectionId,
              pickListItemId: id,
              data: body.data,
              ruleKeys: keys,
              cachedAt: new Date().toISOString(),
            })
              .then(() => setRuleKeyOwner(args.dataCollectionId, keyOf(name), id, reassignRuleKey))
              .catch(() => undefined);
          }
        }
      }
    } catch {
      // Slow, or offline after all: the cached copy stands.
    }
  }
  return args.names.flatMap((name) => {
    const data = byKey.get(keyOf(name));
    return data ? [ruleSourceFromPickList({ title: name, data })] : [];
  });
}
