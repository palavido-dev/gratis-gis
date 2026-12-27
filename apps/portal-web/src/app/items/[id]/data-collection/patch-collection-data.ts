// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataCollectionData, Item } from '@gratis-gis/shared-types';
import { isStaleItemSave, withExpectedUpdatedAt } from '@/lib/item-version';

/** Reads and saves tried when another save lands between the read and the write. */
const SAVE_ATTEMPTS = 3;

/**
 * Save part of a data collection's data without overwriting the rest.
 *
 * Panels on this page each hold the data as it was when the page
 * loaded, so one panel saving its own copy would put back what another
 * panel changed a minute ago. This reads the current data first and
 * applies only the keys given. Returns false when the save failed, with
 * the status for the caller's message.
 *
 * `confirmed` is sent by the collector settings panel after the owner has checked settings that
 * someone else chose; the server refuses a change to them without it. `layers` lists the map layers
 * (`itemId|layerKey`) the owner was shown: the server opens only those, and a layer added since keeps waiting.
 * A save without `layers` (any other panel) opens no waiting layer.
 */
export async function patchCollectionData(
  itemId: string,
  // A key given as undefined is removed from the saved data.
  // `collectorAccess` may name just one of its settings; the other keeps what is saved now.
  patch: { [K in keyof DataCollectionData]?: DataCollectionData[K] | undefined },
  options: { confirmed?: boolean; layers?: string[] } = {},
): Promise<{ ok: true } | { ok: false; status: number }> {
  try {
    // The save names the version it was built on. If two panels or tabs save close together, the
    // server refuses the later one with 409; read again and apply the patch to what is saved now.
    for (let attempt = 1; ; attempt += 1) {
      const cur = await fetch(`/api/portal/items/${itemId}`);
      if (!cur.ok) return { ok: false, status: cur.status };
      const item = (await cur.json()) as Item;
      const saved = item.data as DataCollectionData;
      const merged: DataCollectionData = { ...saved, ...patch } as DataCollectionData;
      if (patch.collectorAccess) merged.collectorAccess = { ...saved.collectorAccess, ...patch.collectorAccess };
      const res = await fetch(`/api/portal/items/${itemId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          withExpectedUpdatedAt(
            {
              data: {
                ...merged,
                // The layers the owner was shown. The server opens only these, and a layer added since keeps waiting.
                ...(options.layers ? { collectorLayersShown: options.layers } : {}),
                ...(options.confirmed ? { confirmCollectorAccess: { layers: options.layers ?? [] } } : {}),
              },
            },
            item.updatedAt,
          ),
        ),
      });
      if (res.ok) return { ok: true };
      if (!isStaleItemSave(res) || attempt >= SAVE_ATTEMPTS) return { ok: false, status: res.status };
    }
  } catch {
    return { ok: false, status: 0 };
  }
}
