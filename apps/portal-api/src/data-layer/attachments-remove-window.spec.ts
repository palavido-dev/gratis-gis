// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { DataLayerAttachmentsController } from './attachments.controller.js';

jest.mock('./data-collection-link.js', () => ({
  linkedDataCollection: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const link = require('./data-collection-link.js') as {
  linkedDataCollection: jest.Mock;
};

/**
 * Removing a photo edits the record. A collector who can only edit their
 * own rows is held to the collection's own-edit window, as on any other
 * edit; owners, admins and all-rows editors are not.
 */

const FID = '00000000-0000-4000-8000-000000000001';
const user = { id: 'u', orgId: 'o' } as never;

function make(opts: { ownRows: boolean; createdAt?: string }) {
  const item = {
    type: 'data_layer',
    data: { version: 3, layers: [{ id: 'poles', geometryType: 'point' }] },
    shares: [],
  };
  const items = {
    get: jest.fn(async () => item),
    assertCanEditData: jest.fn(async () => undefined),
    assertLayerEditingEnabled: jest.fn(),
  };
  const sharing = {
    canDownload: jest.fn(() => true),
    featureScopeFor: jest.fn(async () =>
      opts.ownRows ? { rowScope: 'own', userId: 'u' } : { rowScope: 'all' },
    ),
  };
  const engine = {
    listFeatures: jest.fn(async () => ({
      features: [
        { id: FID, properties: { _created_at: opts.createdAt ?? new Date().toISOString() } },
      ],
    })),
  };
  const attachments = { remove: jest.fn(async () => undefined) };
  const controller = new DataLayerAttachmentsController(
    items as never,
    sharing as never,
    attachments as never,
    {} as never,
    engine as never,
    {} as never,
  );
  return { controller, attachments };
}

const hourAgo = new Date(Date.now() - 3_600_000).toISOString();

describe('removing an attachment and the own-edit window', () => {
  beforeEach(() => link.linkedDataCollection.mockReset());

  it('refuses an own-rows collector once the window has closed', async () => {
    link.linkedDataCollection.mockResolvedValue({ ownEditWindow: 'PT10M', item: { data: {} } });
    const { controller, attachments } = make({ ownRows: true, createdAt: hourAgo });
    await expect(
      controller.remove(user, 'item', 'poles', FID, 'a1', 'dc1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(attachments.remove).not.toHaveBeenCalled();
  });

  it('allows it inside the window', async () => {
    link.linkedDataCollection.mockResolvedValue({ ownEditWindow: 'PT2H', item: { data: {} } });
    const { controller, attachments } = make({ ownRows: true, createdAt: hourAgo });
    await controller.remove(user, 'item', 'poles', FID, 'a1', 'dc1');
    expect(attachments.remove).toHaveBeenCalledWith('item', 'poles', FID, 'a1', { userId: 'u' });
  });

  it('allows it when the collection sets no window', async () => {
    link.linkedDataCollection.mockResolvedValue({ ownEditWindow: undefined, item: { data: {} } });
    const { controller, attachments } = make({ ownRows: true, createdAt: hourAgo });
    await controller.remove(user, 'item', 'poles', FID, 'a1', 'dc1');
    expect(attachments.remove).toHaveBeenCalled();
  });

  it('does not limit an all-rows editor', async () => {
    link.linkedDataCollection.mockResolvedValue({ ownEditWindow: 'PT10M', item: { data: {} } });
    const { controller, attachments } = make({ ownRows: false, createdAt: hourAgo });
    await controller.remove(user, 'item', 'poles', FID, 'a1', 'dc1');
    expect(attachments.remove).toHaveBeenCalled();
    // The collection is read for the view-only check, but the window is not applied to an all-rows editor.
  });

  it('ignores the window without a collection header', async () => {
    const { controller, attachments } = make({ ownRows: true, createdAt: hourAgo });
    await controller.remove(user, 'item', 'poles', FID, 'a1');
    expect(attachments.remove).toHaveBeenCalled();
  });
});
