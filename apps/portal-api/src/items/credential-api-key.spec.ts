// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemCredentialController } from './credential.controller.js';

/**
 * A provider key (#854) can only be stored on a keyed basemap, with the
 * parameter that basemap names, and only by someone who can administer
 * the item.
 */

const user = { id: 'u1', orgId: 'org-1' } as unknown as AuthUser;

function make(item: Record<string, unknown>, canAdmin = true) {
  const credentials = { setCredential: jest.fn(async () => ({ kind: 'api_key', hasSecret: true })) };
  const ctrl = new ItemCredentialController(
    { get: jest.fn(async () => item) } as never,
    { canAdmin: jest.fn(() => canAdmin), canEdit: jest.fn(() => true) } as never,
    credentials as never,
  );
  return { ctrl, credentials };
}

const KEYED = { type: 'basemap', data: { keyed: { param: 'key' } } };

describe('PUT credential with kind api_key', () => {
  it('stores a key on a keyed basemap', async () => {
    const { ctrl, credentials } = make(KEYED);
    await ctrl.put(user, 'id', { kind: 'api_key', param: 'key', key: 'abc' } as never);
    expect(credentials.setCredential).toHaveBeenCalledWith('id', 'u1', {
      kind: 'api_key',
      param: 'key',
      key: 'abc',
    });
  });

  it('refuses an item that is not a keyed basemap', async () => {
    for (const item of [
      { type: 'service', data: { keyed: { param: 'key' } } },
      { type: 'basemap', data: {} },
    ]) {
      const { ctrl, credentials } = make(item);
      await expect(
        ctrl.put(user, 'id', { kind: 'api_key', param: 'key', key: 'abc' } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(credentials.setCredential).not.toHaveBeenCalled();
    }
  });

  it('refuses a parameter the basemap does not name', async () => {
    const { ctrl } = make(KEYED);
    await expect(
      ctrl.put(user, 'id', { kind: 'api_key', param: 'token', key: 'abc' } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('needs admin on the item', async () => {
    const { ctrl } = make(KEYED, false);
    await expect(
      ctrl.put(user, 'id', { kind: 'api_key', param: 'key', key: 'abc' } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
