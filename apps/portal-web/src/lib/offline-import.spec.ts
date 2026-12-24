// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildOfflineRecoveryZip } from './offline-export';
import { readRecoveredWork } from './offline-import';
import type { PendingBlob, QueueRecord } from './offline-store';
import { zipStore } from './zip-store';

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
    expect(work.leftOut).toBe(0);
  });

  it('refuses a copy that belongs to another collection', async () => {
    await expect(readRecoveredWork(await zipOf('dc-2'), 'dc-1')).rejects.toThrow('wrong-collection');
  });

  it('refuses a zip that is not a saved copy', async () => {
    await expect(readRecoveredWork(new Uint8Array([1, 2, 3, 4]), 'dc-1')).rejects.toThrow();
  });
});

describe('readRecoveredWork with the copy a phone writes', () => {
  // The same manifest the Android and iOS tests check their writers against.
  const fixtureDir = join(__dirname, '../../../../clients/rescue-fixture');
  const manifest = readFileSync(join(fixtureDir, 'pending-edits.json'));
  const phoneZip = () =>
    zipStore([
      { name: 'pending-edits.json', data: new Uint8Array(manifest) },
      { name: 'files/b1/a.jpg', data: Uint8Array.from([1, 2, 3]) },
      { name: 'files/b2/b.jpg', data: Uint8Array.from([4, 5, 6]) },
      { name: 'files/b3/z.jpg', data: Uint8Array.from([7, 8, 9]) },
    ]);

  it('puts a form photo in its record, keeps a layer attachment as a file, and leaves out a photo whose record is gone', async () => {
    const work = await readRecoveredWork(phoneZip(), 'dc-1');
    expect(work.edits.map((e) => e.op)).toEqual(['insert', 'insert', 'update']);
    const withPhoto = work.edits[0]!;
    expect(withPhoto.properties?.note).toBe('hydrant');
    const answer = withPhoto.properties?.photos as Array<Record<string, unknown>>;
    expect(answer).toHaveLength(1);
    expect(answer[0]).toMatchObject({ name: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 3 });
    expect(String(answer[0]!.dataUrl)).toBe('data:image/jpeg;base64,AQID');
    expect(work.edits[1]!.properties).toEqual({ name: 'Oak' });
    expect(work.edits[2]!.baseObservationId).toBe('obs-9');
    expect(work.files.map((f) => f.fileName)).toEqual(['b.jpg']);
    expect(work.files[0]!.globalId).toBe('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    expect(work.leftOut).toBe(1);
    expect(work.skipped).toBe(0);
  });
});

describe('readRecoveredWork with files taken for the entries of a repeating group', () => {
  const GID2 = '22222222-2222-2222-2222-222222222222';
  const copy = (zipFiles: Array<Record<string, unknown>>) =>
    zipStore([
      {
        name: 'pending-edits.json',
        data: new TextEncoder().encode(
          JSON.stringify({
            kind: 'gratisgis-offline-recovery',
            version: 1,
            dataCollectionId: 'dc-1',
            records: [
              {
                id: 'q1',
                op: 'insert',
                dataLayerId: 'dl-1',
                layerKey: 'points',
                globalId: GID2,
                geometry: null,
                properties: { visits: [{ _eid: 'aaa', note: 'one' }, { _eid: 'bbb', note: 'two' }] },
                schemaHash: 'abc',
              },
            ],
            files: zipFiles,
          }),
        ),
      },
      { name: 'files/b1/a.jpg', data: Uint8Array.from([1, 2, 3]) },
      { name: 'files/b2/b.jpg', data: Uint8Array.from([4, 5, 6]) },
    ]);
  const file = (blobId: string, name: string, fieldKey: string) => ({
    blobId,
    dataLayerId: 'dl-1',
    layerKey: 'points',
    globalId: GID2,
    fileName: name,
    mimeType: 'image/jpeg',
    fieldKey,
    path: `files/${blobId}/${name}`,
  });

  it('puts each file in the entry its id names and leaves no entry id in the record', async () => {
    const work = await readRecoveredWork(
      copy([file('b1', 'a.jpg', 'visits[~bbb].photo'), file('b2', 'b.jpg', 'visits[~zzz].photo')]),
      'dc-1',
    );
    const visits = work.edits[0]!.properties?.visits as Array<Record<string, unknown>>;
    expect(visits).toHaveLength(2);
    expect(visits[0]).toEqual({ note: 'one' });
    expect(visits[1]).toMatchObject({ note: 'two' });
    expect((visits[1]!.photo as unknown[])).toHaveLength(1);
    expect(JSON.stringify(work.edits[0]!.properties)).not.toContain('_eid');
    expect(work.leftOut).toBe(1);
  });
});
