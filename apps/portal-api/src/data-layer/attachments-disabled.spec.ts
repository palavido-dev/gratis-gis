// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import { assertAttachmentAccess } from './attachments-access.js';

/**
 * Turning attachments off on a layer blocks new ones only. Existing
 * attachments stay listable and downloadable, and turning the flag
 * back on restores uploads with nothing lost.
 */

function harness(
  attachmentsEnabled: boolean | undefined,
  canEdit = true,
) {
  const item = {
    type: 'data_layer',
    data: {
      version: 3,
      layers: [
        {
          id: 'poles',
          ...(attachmentsEnabled === undefined ? {} : { attachmentsEnabled }),
          geometryType: 'point',
        },
      ],
    },
    shares: [],
  };
  const items = {
    get: jest.fn(async () => item),
    assertCanEditData: jest.fn(async () => {
      if (!canEdit) throw new ForbiddenException('No edit rights');
    }),
    assertLayerEditingEnabled: jest.fn(),
  };
  const sharing = {
    canDownload: jest.fn(() => true),
    featureScopeFor: jest.fn(async () => ({})),
  };
  return { items, sharing };
}

const user = { id: 'u', orgId: 'o' } as never;

async function run(
  enabled: boolean | undefined,
  mode: 'download' | 'write' | 'remove',
  canEdit = true,
) {
  const { items, sharing } = harness(enabled, canEdit);
  return assertAttachmentAccess(
    items as never,
    sharing as never,
    user,
    'item',
    'poles',
    mode,
  );
}

describe('attachments disabled on a layer', () => {
  it('refuses new attachments', async () => {
    await expect(run(false, 'write')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('still lists and downloads existing attachments', async () => {
    await expect(run(false, 'download')).resolves.toBeDefined();
  });

  it('still lets existing attachments be removed', async () => {
    await expect(run(false, 'remove')).resolves.toBeDefined();
  });

  it('does not let someone without edit rights remove, on or off', async () => {
    await expect(run(false, 'remove', false)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(run(true, 'remove', false)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('accepts new attachments when enabled', async () => {
    await expect(run(true, 'write')).resolves.toBeDefined();
  });

  it('treats a missing flag as enabled', async () => {
    await expect(run(undefined, 'write')).resolves.toBeDefined();
  });
});
