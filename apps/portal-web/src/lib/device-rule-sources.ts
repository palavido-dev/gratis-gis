// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PickListData, RuleSource } from '@gratis-gis/shared-types';
import { pickListsNamed, type TitledPickList } from './device-rules';
import { listTitledPickListsForDeployment, putPickList } from './offline-store';

/** Longest a save waits on the network for a pick list before using the copy the device holds. */
export const RULE_LIST_FETCH_TIMEOUT_MS = 2000;

/**
 * The pick lists a layer's rules read, as rule sources. Online they are
 * fetched fresh, each fetch capped at a couple of seconds so a save never
 * hangs on weak signal; a slow or failed fetch falls back to the copy cached
 * at download time. A fresh copy is written back to the cache. A list that was
 * deleted or renamed since the download stays in the cache until the next
 * download, so it can still be used here; the server decides at sync. A name that matches no list, or more than one, gives
 * no source, so the rule that reads it is skipped on the device and the server
 * applies it at sync.
 */
export async function loadRuleSources(args: {
  names: readonly string[];
  online: boolean;
  dataCollectionId: string;
  /** The layer's data layer item and sublayer key, to ask the server which list each name means. */
  dataLayerId: string;
  layerKey: string;
}): Promise<RuleSource[]> {
  if (args.names.length === 0) return [];
  const byTitle = new Map<string, TitledPickList>();
  try {
    for (const l of await listTitledPickListsForDeployment(args.dataCollectionId)) {
      byTitle.set(l.title.toLowerCase(), l);
    }
  } catch {
    // No cache: fall through to the network.
  }
  if (args.online) {
    try {
      // The server says which pick list each name means (resolved as the
      // layer's owner), so the device never guesses by title.
      const idsRes = await fetch(`/api/portal/items/${args.dataLayerId}/rule-lists`, {
        signal: AbortSignal.timeout(RULE_LIST_FETCH_TIMEOUT_MS),
      });
      if (idsRes.ok) {
        const { lists } = (await idsRes.json()) as { lists?: Record<string, Record<string, string | null>> };
        const byName = lists?.[args.layerKey] ?? {};
        for (const name of args.names) {
          const id = byName[name];
          if (!id) {
            // The server found no pick list for this name: never use a cached guess.
            byTitle.delete(name.toLowerCase());
            continue;
          }
          const item = await fetch(`/api/portal/items/${id}`, { signal: AbortSignal.timeout(RULE_LIST_FETCH_TIMEOUT_MS) });
          if (!item.ok) continue;
          const body = (await item.json()) as { data?: PickListData };
          if (body.data) {
            byTitle.set(name.toLowerCase(), { title: name, data: body.data });
            void putPickList({
              dataCollectionId: args.dataCollectionId,
              pickListItemId: id,
              data: body.data,
              title: name,
              cachedAt: new Date().toISOString(),
            }).catch(() => undefined);
          }
        }
      }
    } catch {
      // Slow, or offline after all: the cached copy stands.
    }
  }
  return pickListsNamed(args.names, [...byTitle.values()]);
}
