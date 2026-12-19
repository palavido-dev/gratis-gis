// SPDX-License-Identifier: AGPL-3.0-or-later
import { buildOfflineRecoveryZip } from './offline-export';
import { readRecoveredWork } from './offline-import';
import type { PendingBlob, QueueRecord } from './offline-store';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const GID = '11111111-1111-1111-1111-111111111111';

function record(): QueueRecord {
  return {
    id: 'op-1',
    dataCollectionId: 'dc-1',
    op: 'insert',
    dataLayerId: 'layer-1',
    layerKey: 'points',
    globalId: GID,
    geometry: { type: 'Point', coordinates: [-80.1, 35.2] },
    properties: { note: 'hydrant' },
    queuedAt: '2026-11-08T12:00:00.000Z',
    schemaHash: 'abc',
    syncStatus: 'pending',
    ownerUserId: 'user-1',
  };
}

function photo(): PendingBlob {
  return {
    blobId: 'blob-1',
    dataCollectionId: 'dc-1',
    dataLayerId: 'layer-1',
    layerKey: 'points',
    globalId: GID,
    fileName: 'hydrant.png',
    mimeType: 'image/png',
    sizeBytes: PNG.byteLength,
    blob: new Blob([PNG], { type: 'image/png' }),
    capturedAt: '2026-11-08T12:00:00.000Z',
    ownerUserId: 'user-1',
  };
}

async function zipOf(collection = 'dc-1') {
  const { bytes } = await buildOfflineRecoveryZip({
    dataCollectionId: collection,
    deploymentTitle: 'Maple Street',
    userId: 'ada',
    exportedAt: '2026-11-08T15:00:00.000Z',
    records: [record()],
    blobs: [photo()],
  });
  return bytes;
}

describe('readRecoveredWork', () => {
  it('reads back what the export wrote, photo bytes included', async () => {
    const work = await readRecoveredWork(await zipOf(), 'dc-1');
    expect(work.skipped).toBe(0);
    expect(work.edits).toHaveLength(1);
    expect(work.edits[0]).toMatchObject({ op: 'insert', globalId: GID, layerKey: 'points', schemaHash: 'abc' });
    expect(work.files).toHaveLength(1);
    expect(work.files[0]?.fileName).toBe('hydrant.png');
    expect(work.files[0]?.globalId).toBe(GID);
    expect(work.files[0]?.blob.size).toBe(PNG.byteLength);
  });

  it('refuses a copy that belongs to another collection', async () => {
    await expect(readRecoveredWork(await zipOf('dc-2'), 'dc-1')).rejects.toThrow('wrong-collection');
  });

  it('refuses a zip that is not a saved copy', async () => {
    await expect(readRecoveredWork(new Uint8Array([1, 2, 3, 4]), 'dc-1')).rejects.toThrow();
  });
});
