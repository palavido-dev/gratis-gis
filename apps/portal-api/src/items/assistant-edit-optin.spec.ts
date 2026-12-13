// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { ItemsService } from './items.service.js';

/**
 * Whether assistants may plan edits of a layer (layers[].assistantEdit) is
 * the owner's call, like sharing. An editor can save the layer, but not
 * change that setting. Bare-service harness, as in tile-settings-write-path.spec.ts.
 */

const user = { id: 'u1', orgId: 'o1', orgRole: 'contributor' } as unknown as AuthUser;

const layerData = (mode?: string) => ({
  version: 3,
  layers: [{ id: 'l1', geometryType: 'point', fields: [], ...(mode ? { assistantEdit: mode } : {}) }],
});

function make(opts: { isOwner: boolean; stored?: string | undefined }) {
  const item = { id: 'i1', orgId: 'o1', type: 'data_layer', access: 'private', data: layerData(opts.stored), updatedAt: new Date(), tags: [] };
  const svc = Object.create(ItemsService.prototype) as ItemsService;
  Object.assign(svc, {
    get: async () => item,
    prisma: { itemShare: { findMany: async () => [] } },
    sharing: { canEdit: () => true, canConfigure: () => true, canAdmin: () => opts.isOwner },
  });
  return svc;
}

const REFUSAL = /whether assistants may edit a layer/;

describe('assistantEdit on a data layer', () => {
  it('cannot be changed by an editor who is not the owner or an admin', async () => {
    const svc = make({ isOwner: false });
    await expect(svc.update(user, 'i1', { data: layerData('review') } as never)).rejects.toThrow(REFUSAL);
    await expect(svc.update(user, 'i1', { data: layerData('review') } as never)).rejects.toBeInstanceOf(ForbiddenException);
    const on = make({ isOwner: false, stored: 'review' });
    await expect(on.update(user, 'i1', { data: layerData() } as never)).rejects.toThrow(REFUSAL);
    await expect(on.update(user, 'i1', { data: layerData('off') } as never)).rejects.toThrow(REFUSAL);
  });
  it('may be sent back unchanged by an editor', async () => {
    for (const stored of [undefined, 'off', 'review']) {
      const svc = make({ isOwner: false, stored });
      // Whatever happens later in the save, it is not this refusal.
      await expect(svc.update(user, 'i1', { data: layerData(stored) } as never)).rejects.not.toThrow(REFUSAL);
    }
  });
  it('may be changed by the owner or an admin', async () => {
    const svc = make({ isOwner: true });
    await expect(svc.update(user, 'i1', { data: layerData('review') } as never)).rejects.not.toThrow(REFUSAL);
  });
});
