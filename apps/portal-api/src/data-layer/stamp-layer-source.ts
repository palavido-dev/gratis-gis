// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Prisma } from '@prisma/client';

/** Provenance block written to `data.layers[].source` after an import. */
export interface V3LayerSourceStamp {
  fileName: string;
  format: string;
  sizeBytes: number;
  importedAt: string;
  importedBy: string;
  note?: string;
  sourceSrs?: string | null;
  /** The layer's syncVersion right after the import committed. */
  copySyncVersion?: number;
  /** When that copy committed. Both copy fields are kept as they were by a stamp that leaves them out (an append). */
  copiedAt?: string;
}

/**
 * The stamp waits for the row lock a sync commit holds, which can be a while for a big layer, and
 * it may start while an import has the connection pool busy. Prisma's defaults (2 s to get a
 * connection, 5 s for the whole transaction, lock wait included) would fail an import that has
 * already loaded all its data, only to record where it came from.
 */
export const STAMP_TX_OPTIONS = { maxWait: 10_000, timeout: 60_000 } as const;

/** The slice of PrismaClient this helper needs. */
export interface StampLayerSourcePrisma {
  $transaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T>;
}

/**
 * Merge a `source` block onto one layer of a v3 data_layer item.
 *
 * ONE implementation, shared by the streaming ingest endpoint and the
 * import-jobs worker. Both used to read the whole `data` document and
 * write it all back without a lock. A syncVersion bump committed by
 * commitLayerSync or commitCopiedLayer in between was then overwritten
 * with the older value, the cursor went backwards, and delta clients
 * skipped edits for good.
 *
 * Now the row is re-read under the same `FOR UPDATE` lock those
 * writers take, and only `source` on the named layer changes. Every
 * other key on the current row, syncVersion included, is kept as is.
 *
 * Returns true when a write happened. Non-v3 items, missing items and
 * unknown layers are left untouched.
 */
export async function stampV3LayerSource(
  prisma: StampLayerSourcePrisma,
  itemId: string,
  layerId: string,
  source: V3LayerSourceStamp,
  /** keepNewer: leave a source that is newer than this stamp alone (a stamp repeated late must not bring an older file's name back). */
  options: { keepNewer?: boolean } = {},
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ data: unknown }>>`
      SELECT data_json AS data FROM item WHERE id = ${itemId}::uuid FOR UPDATE
    `;
    const current = locked[0]?.data as
      | { version?: number; layers?: Array<Record<string, unknown>> }
      | null
      | undefined;
    if (!current || current.version !== 3 || !Array.isArray(current.layers)) {
      return false;
    }
    let changed = false;
    const nextLayers = current.layers.map((layer) => {
      if ((layer as { id?: unknown }).id !== layerId) return layer;
      const old = (layer as { source?: { copySyncVersion?: number; copiedAt?: string; importedAt?: string } }).source;
      if (options.keepNewer && old?.importedAt && new Date(old.importedAt).getTime() > new Date(source.importedAt).getTime()) {
        return layer;
      }
      changed = true;
      const keep: Partial<V3LayerSourceStamp> = {};
      if (source.copySyncVersion === undefined && old?.copySyncVersion !== undefined) {
        keep.copySyncVersion = old.copySyncVersion;
        if (old.copiedAt !== undefined) keep.copiedAt = old.copiedAt;
      }
      return { ...layer, source: { ...source, ...keep } };
    });
    if (!changed) return false;
    await tx.item.update({
      where: { id: itemId },
      data: {
        data: {
          ...(current as object),
          layers: nextLayers,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    return true;
  }, STAMP_TX_OPTIONS);
}
