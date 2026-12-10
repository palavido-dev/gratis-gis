// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException } from '@nestjs/common';

import { TileLayerService } from './tile-layer.service.js';

/**
 * A retry of a slow finalize used to start a second conversion of the
 * same item beside the first. One finalize per item at a time.
 */
describe('TileLayerService.finalizeUpload guard', () => {
  it('refuses a second finalize of the same item while one runs', async () => {
    const svc = new TileLayerService({} as never, {} as never, {} as never, {} as never, {} as never);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const once = jest
      .spyOn(svc as unknown as { finalizeUploadOnce: () => Promise<unknown> }, 'finalizeUploadOnce')
      .mockImplementation(async () => {
        await gate;
        return {};
      });
    const input = { storageKey: 'k', storageUrl: 'u', fileName: 'a.tif', sizeBytes: 1 };
    const first = svc.finalizeUpload({} as never, 'item-1', input);
    await expect(svc.finalizeUpload({} as never, 'item-1', input)).rejects.toBeInstanceOf(
      ConflictException,
    );
    // Another item is not blocked.
    const other = svc.finalizeUpload({} as never, 'item-2', input);
    release();
    await Promise.all([first, other]);
    expect(once).toHaveBeenCalledTimes(2);
    // Free again once the first finished.
    await expect(svc.finalizeUpload({} as never, 'item-1', input)).resolves.toEqual({});
  });
});

/**
 * A replaced tile file is deleted once nothing serves it (#1373), and a
 * file still used elsewhere or still served by the layer is kept.
 */
describe('TileLayerService.finalizeUpload replaced files', () => {
  const ORG = '6622a85d-8ddd-4bab-b276-73f37fe6fd6d';
  const OLD = `item-tile-layer/o/${ORG}/11111111-1111-4111-8111-111111111111`;
  const OLD_COG = `item-tile-layer/o/${ORG}/22222222-2222-4222-8222-222222222222`;
  const NEW = `item-tile-layer/o/${ORG}/33333333-3333-4333-8333-333333333333`;

  function build(referenced: boolean, result: Record<string, unknown>) {
    const storage = { deleteObject: jest.fn(async (_key: string, _owner?: unknown) => true) };
    const prisma = { $queryRaw: jest.fn(async () => [{ found: referenced }]) };
    const items = {
      get: jest.fn(async () => ({ orgId: ORG, data: { storageKey: OLD, cogStorageKey: OLD_COG } })),
    };
    const svc = new TileLayerService(
      items as never,
      {} as never,
      storage as never,
      prisma as never,
      {} as never,
    );
    jest
      .spyOn(svc as unknown as { finalizeUploadOnce: () => Promise<unknown> }, 'finalizeUploadOnce')
      .mockResolvedValue(result);
    return { svc, storage };
  }
  const input = { storageKey: NEW, storageUrl: 'u', fileName: 'a.pmtiles', sizeBytes: 1 };

  it('deletes the old files after a replace', async () => {
    const { svc, storage } = build(false, { storageKey: NEW });
    await svc.finalizeUpload({} as never, 'item-1', input);
    expect(storage.deleteObject.mock.calls.map((c) => c[0]).sort()).toEqual([OLD, OLD_COG].sort());
  });

  it('keeps a file the layer still serves', async () => {
    const { svc, storage } = build(false, { storageKey: NEW, cogStorageKey: OLD_COG });
    await svc.finalizeUpload({} as never, 'item-1', input);
    expect(storage.deleteObject.mock.calls.map((c) => c[0])).toEqual([OLD]);
  });

  it('keeps a file another item still points at', async () => {
    const { svc, storage } = build(true, { storageKey: NEW });
    await svc.finalizeUpload({} as never, 'item-1', input);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });
});
