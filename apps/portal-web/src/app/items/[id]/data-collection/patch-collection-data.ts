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
 */
export async function patchCollectionData(
  itemId: string,
  // A key given as undefined is removed from the saved data.
  patch: { [K in keyof DataCollectionData]?: DataCollectionData[K] | undefined },
): Promise<{ ok: true } | { ok: false; status: number }> {
  try {
    // The save names the version it was built on. If two panels or tabs save close together, the
    // server refuses the later one with 409; read again and apply the patch to what is saved now.
    for (let attempt = 1; ; attempt += 1) {
      const cur = await fetch(`/api/portal/items/${itemId}`);
      if (!cur.ok) return { ok: false, status: cur.status };
      const item = (await cur.json()) as Item;
      const res = await fetch(`/api/portal/items/${itemId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          withExpectedUpdatedAt({ data: { ...(item.data as DataCollectionData), ...patch } }, item.updatedAt),
        ),
      });
      if (res.ok) return { ok: true };
      if (!isStaleItemSave(res) || attempt >= SAVE_ATTEMPTS) return { ok: false, status: res.status };
    }
  } catch {
    return { ok: false, status: 0 };
  }
}
