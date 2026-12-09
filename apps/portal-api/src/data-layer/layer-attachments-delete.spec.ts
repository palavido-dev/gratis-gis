// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';

import { DataLayerLayerAttachmentsController } from './layer-attachments.controller.js';

/**
 * Deleting every attachment on a layer is an explicit action: owner
 * or admin only, only while attachments are off, and only with the
 * layer name typed back.
 */

function make(opts: { admin: boolean; attachmentsEnabled?: boolean }) {
  const item = {
    type: 'data_layer',
    data: {
      layers: [
        {
          id: 'lyr_1',
          name: 'poles',
          ...(opts.attachmentsEnabled === undefined
            ? {}
            : { attachmentsEnabled: opts.attachmentsEnabled }),
        },
      ],
    },
  };
  const items = { get: jest.fn(async () => item) };
  const sharing = { canAdmin: jest.fn(() => opts.admin) };
  const attachments = { removeAllForLayer: jest.fn(async () => ({ deleted: 7, keptFormPhotos: 2 })) };
  const audit = { record: jest.fn(async () => undefined) };
  const controller = new DataLayerLayerAttachmentsController(
    items as never,
    sharing as never,
    attachments as never,
    audit as never,
  );
  return { controller, attachments, audit };
}

const user = { id: 'u', orgId: 'o' } as never;

describe('delete every attachment on a layer', () => {
  it('deletes and reports the count when off and confirmed', async () => {
    const { controller, attachments, audit } = make({
      admin: true,
      attachmentsEnabled: false,
    });
    await expect(
      controller.removeAll(user, 'item', 'lyr_1', { confirm: 'poles' }),
    ).resolves.toEqual({ deleted: 7, keptFormPhotos: 2 });
    expect(attachments.removeAllForLayer).toHaveBeenCalledWith('item', 'lyr_1');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'layer.attachments_delete',
        targetId: 'item',
        outcome: 'succeeded',
        detail: { layerId: 'lyr_1', deleted: 7, keptFormPhotos: 2 },
      }),
    );
  });

  it('records a failed delete in the audit log and rethrows', async () => {
    const { controller, attachments, audit } = make({
      admin: true,
      attachmentsEnabled: false,
    });
    attachments.removeAllForLayer.mockRejectedValueOnce(new Error('boom'));
    await expect(
      controller.removeAll(user, 'item', 'lyr_1', { confirm: 'poles' }),
    ).rejects.toThrow('boom');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'layer.attachments_delete',
        outcome: 'failed',
      }),
    );
  });

  it('refuses while attachments are still on', async () => {
    const { controller, attachments } = make({
      admin: true,
      attachmentsEnabled: true,
    });
    await expect(
      controller.removeAll(user, 'item', 'lyr_1', { confirm: 'poles' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(attachments.removeAllForLayer).not.toHaveBeenCalled();
  });

  it('treats a missing flag as on and refuses', async () => {
    const { controller } = make({ admin: true });
    await expect(
      controller.removeAll(user, 'item', 'lyr_1', { confirm: 'poles' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a wrong confirmation', async () => {
    const { controller, attachments, audit } = make({
      admin: true,
      attachmentsEnabled: false,
    });
    await expect(
      controller.removeAll(user, 'item', 'lyr_1', { confirm: 'Poles' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(attachments.removeAllForLayer).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses someone who is not owner or admin', async () => {
    const { controller, attachments } = make({
      admin: false,
      attachmentsEnabled: false,
    });
    await expect(
      controller.removeAll(user, 'item', 'lyr_1', { confirm: 'poles' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(attachments.removeAllForLayer).not.toHaveBeenCalled();
  });
});
