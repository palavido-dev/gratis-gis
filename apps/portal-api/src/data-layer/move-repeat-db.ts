// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The database writes of the repeat flag outside the move-state route. All of them only ever switch it off.
// A phone read of the change feed, sharing the layer's item, and another item beginning to mention it each end
// it for good, so undoing the sharing or the mention later does not allow a repeat copy again.

import { ConflictException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { lockItemRow, withLockedItem } from '../items/item-data-lock.js';
import { repeatAfterExposure, repeatAfterPhoneRead } from './move-repeat.js';

type Db = {
  $queryRaw<T>(q: TemplateStringsArray, ...v: unknown[]): Promise<T>;
  $transaction<R>(fn: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R>;
};

type Next = typeof repeatAfterPhoneRead;

async function endFlags(prisma: Db, itemId: string, layerId: string | null, next: Next): Promise<void> {
  const on = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT 1 AS n FROM item
    WHERE id = ${itemId}::uuid
      AND jsonb_path_exists(data_json, '$.layers[*] ? (@.moveRepeat.allowed == true)')`;
  if (on.length === 0) return;
  try {
    await writeFlags(prisma, itemId, layerId, next);
  } catch (err) {
    // Always keep the real cause in the log. Only a lock or a timeout is "try again"; anything else is a real failure.
    // Only the name and code: a validation error's message can hold the item's whole data.
    const e = err as { name?: unknown; code?: unknown } | null;
    log.warn(`Ending the repeat flag of item ${itemId} failed: ${String(e?.name ?? 'Error')} ${String(e?.code ?? '')}`.trim());
    if (err instanceof ConflictException) throw err;
    if (isLockOrTimeout(err)) {
      throw new ConflictException('A layer this uses is being copied right now. Try again in a moment.');
    }
    throw err;
  }
}

const log = new Logger('MoveRepeat');

/**
 * A wait that ran out or a lock that could not be taken: Prisma's transaction start and write-conflict codes
 * (P2028, P2034), and Postgres's lock not available, deadlock, serialization failure and statement timeout.
 */
export function isLockOrTimeout(err: unknown): boolean {
  const e = err as { code?: unknown; meta?: { code?: unknown }; cause?: { code?: unknown }; message?: unknown } | null;
  const codes = [e?.code, e?.meta?.code, e?.cause?.code].filter((c): c is string => typeof c === 'string');
  if (codes.some((c) => ['P2028', 'P2034', '55P03', '40P01', '40001', '57014'].includes(c))) return true;
  const msg = typeof e?.message === 'string' ? e.message : '';
  return /Unable to start a transaction in the given time|lock timeout|could not obtain lock|deadlock detected|canceling statement due to (lock|statement) timeout/i.test(msg);
}

async function writeFlags(prisma: Db, itemId: string, layerId: string | null, next: Next): Promise<void> {
  await withLockedItem(prisma, itemId, (tx, locked) => writeLocked(tx, itemId, layerId, next, locked));
}

async function writeLocked(
  tx: Prisma.TransactionClient,
  itemId: string,
  layerId: string | null,
  next: Next,
  locked: { data: unknown } | null,
): Promise<void> {
  if (!locked) return;
  const data = locked.data as { layers?: Array<Record<string, unknown>> } | null;
  if (!Array.isArray(data?.layers)) return;
  let changed = false;
  const layers = data!.layers!.map((l) => {
    if (layerId !== null && l.id !== layerId) return l;
    const flag = next(l as never);
    if (!flag) return l;
    changed = true;
    return { ...l, moveRepeat: flag };
  });
  if (!changed) return;
  await tx.item.update({ where: { id: itemId }, data: { data: { ...(data as object), layers } as never } });
}

/**
 * Called by the change feed route. Almost always a single cheap read that finds nothing to do (the layer was
 * never in a move, or the flag is already off). Only a layer whose flag is still on takes the item lock and
 * writes, once.
 */
export async function endRepeatOnPhoneRead(prisma: Db, itemId: string, layerId: string): Promise<void> {
  await endFlags(prisma, itemId, layerId, repeatAfterPhoneRead);
}

/** Called before a share or an access change is written: every layer of the item loses the flag for good. */
export async function endRepeatOnExposure(prisma: Db, itemId: string): Promise<void> {
  await endFlags(prisma, itemId, null, repeatAfterExposure);
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Called before an item is created or its data is saved: any other data layer of the organization that the
 * new data names loses the flag for good. A map, app or collection that names a layer is how a phone gets
 * its rows, so removing the mention later must not allow a repeat copy again.
 */
export async function endRepeatForMentions(
  prisma: Db,
  orgId: string,
  selfId: string | null,
  data: unknown,
): Promise<void> {
  if (data === null || data === undefined) return;
  const text = JSON.stringify(data);
  const found = text ? text.match(UUID) : null;
  if (!found) return;
  const ids = [...new Set(found.map((f) => f.toLowerCase()))].filter((f) => f !== selfId);
  if (ids.length === 0) return;
  const hit = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id::text AS id FROM item
    WHERE org_id = ${orgId}::uuid AND id = ANY(${ids}::uuid[])
      AND jsonb_path_exists(data_json, '$.layers[*] ? (@.moveRepeat.allowed == true)')`;
  for (const row of hit) await endRepeatOnExposure(prisma, row.id);
}

/**
 * The same as endRepeatForMentions, for a caller that is already inside a transaction (the archive import,
 * which creates items in one). Takes each named layer's row lock in that transaction.
 */
export async function endRepeatForMentionsIn(
  tx: Prisma.TransactionClient,
  orgId: string,
  selfId: string | null,
  data: unknown,
): Promise<void> {
  if (data === null || data === undefined) return;
  const text = JSON.stringify(data);
  const found = text ? text.match(UUID) : null;
  if (!found) return;
  const ids = [...new Set(found.map((f) => f.toLowerCase()))].filter((f) => f !== selfId);
  if (ids.length === 0) return;
  const hit = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id::text AS id FROM item
    WHERE org_id = ${orgId}::uuid AND id = ANY(${ids}::uuid[])
      AND jsonb_path_exists(data_json, '$.layers[*] ? (@.moveRepeat.allowed == true)')`;
  for (const row of hit) {
    await writeLocked(tx, row.id, null, repeatAfterExposure, await lockItemRow(tx, row.id));
  }
}
