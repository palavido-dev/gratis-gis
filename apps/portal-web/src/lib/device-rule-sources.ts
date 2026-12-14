// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PickListData, RuleSource } from '@gratis-gis/shared-types';
import { pickListsNamed, type TitledPickList } from './device-rules';
import { listTitledPickListsForDeployment } from './offline-store';

/** Pick lists by item title, as the index route lists them. */
interface IndexRow {
  id: string;
  title: string;
}

/**
 * The pick lists a layer's rules read, as rule sources. Online they are
 * fetched fresh; with no signal, or when a fetch fails, the copy cached at
 * download time is used. A name that matches no list, or more than one, gives
 * no source, so the rule that reads it is skipped on the device and the server
 * applies it at sync.
 */
export async function loadRuleSources(args: {
  names: readonly string[];
  online: boolean;
  dataCollectionId: string;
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
      const res = await fetch('/api/portal/items?type=pick_list');
      if (res.ok) {
        const rows = (await res.json()) as IndexRow[];
        for (const name of args.names) {
          const hits = rows.filter((r) => r.title.toLowerCase() === name.toLowerCase());
          if (hits.length !== 1) {
            // Ambiguous or absent online: never use a cached guess for it.
            if (hits.length > 1) byTitle.delete(name.toLowerCase());
            continue;
          }
          const item = await fetch(`/api/portal/items/${hits[0]!.id}`);
          if (!item.ok) continue;
          const body = (await item.json()) as { title?: string; data?: PickListData };
          if (body.data) byTitle.set(name.toLowerCase(), { title: hits[0]!.title, data: body.data });
        }
      }
    } catch {
      // Offline after all: the cached copy stands.
    }
  }
  return pickListsNamed(args.names, [...byTitle.values()]);
}
