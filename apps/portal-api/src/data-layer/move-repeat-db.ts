// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one database write of the repeat flag outside the move-state route: a phone read ends it for good.

import type { Prisma } from '@prisma/client';
import { withLockedItem } from '../items/item-data-lock.js';
import { repeatAfterPhoneRead } from './move-repeat.js';

type Db = {
  $queryRaw<T>(q: TemplateStringsArray, ...v: unknown[]): Promise<T>;
  $transaction<R>(fn: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R>;
};

/**
 * Called by the change feed route. Almost always a single cheap read that finds nothing to do (the layer was
 * never in a move, or the flag is already off). Only a layer whose flag is still on takes the item lock and
 * writes, once.
 */
export async function endRepeatOnPhoneRead(prisma: Db, itemId: string, layerId: string): Promise<void> {
  const on = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT 1 AS n FROM item
    WHERE id = ${itemId}::uuid
      AND jsonb_path_exists(data_json, '$.layers[*] ? (@.id == $id && @.moveRepeat.allowed == true)', jsonb_build_object('id', ${layerId}::text))`;
  if (on.length === 0) return;
  await withLockedItem(prisma, itemId, async (tx, locked) => {
    if (!locked) return;
    const data = locked.data as { layers?: Array<Record<string, unknown>> } | null;
    const layers = Array.isArray(data?.layers) ? data!.layers!.slice() : [];
    const at = layers.findIndex((l) => l.id === layerId);
    if (at < 0) return;
    const flag = repeatAfterPhoneRead(layers[at] as never);
    if (!flag) return;
    layers[at] = { ...layers[at]!, moveRepeat: flag };
    await tx.item.update({ where: { id: itemId }, data: { data: { ...(data as object), layers } as never } });
  });
}
