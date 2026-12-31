// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import { ROLE_BASELINES, type CapabilityKey } from '../auth/capabilities.js';
import { dropServerOwnedLayerKeys } from './item-data-lock.js';
import { ItemsService } from './items.service.js';

/**
 * A new data layer starts without the layer fields only the server may set (move state, copy point, sync
 * version, attachment edit count), however the create call came in: the API, an app package, the AI build
 * or a template all go through ItemsService.create.
 */

function contributor(): AuthUser {
  return {
    id: '00000000-0000-0000-0000-0000000000aa',
    orgId: '00000000-0000-0000-0000-0000000000bb',
    orgRole: 'contributor',
    capabilities: new Set<CapabilityKey>(ROLE_BASELINES.contributor),
  } as unknown as AuthUser;
}

const MADE_UP = {
  syncVersion: 40,
  attachmentEdits: 7,
  copyPoint: { syncVersion: 40, copiedAt: '2026-12-01T00:00:00.000Z', attachmentEdits: 7, copyJobId: 'x' },
  moveState: { state: 'verified', history: [{ state: 'verified', by: 'someone else', at: '2026-12-01T00:00:00.000Z' }] },
};

describe('a new data layer starts without server-owned layer fields', () => {
  it('drops them from every layer on create and keeps everything else', async () => {
    let stored: unknown;
    const svc = Object.create(ItemsService.prototype) as ItemsService;
    Object.assign(svc, {
      prisma: {
        item: {
          create: async (args: { data: { data?: unknown; type?: unknown } }) => {
            stored = args.data.data;
            return { id: 'i', type: args.data.type, data: args.data.data, updatedAt: new Date() };
          },
        },
      },
    });
    await svc.create(contributor(), {
      type: 'data_layer',
      title: 'L',
      data: {
        version: 3,
        storageType: 'postgis',
        layers: [
          { id: 'a', label: 'A', geometryType: 'point', fields: [{ name: 'n', type: 'string' }], ...MADE_UP },
          { id: 'b', label: 'B', geometryType: 'point', fields: [{ name: 'n', type: 'string' }], ...MADE_UP },
        ],
      },
    } as never);
    const layers = (stored as { layers: Array<Record<string, unknown>> }).layers;
    expect(layers).toHaveLength(2);
    for (const l of layers) {
      for (const k of Object.keys(MADE_UP)) expect(l).not.toHaveProperty(k);
      expect(l.label).toMatch(/^[AB]$/);
    }
  });

  it('leaves data without a layer list alone', () => {
    expect(dropServerOwnedLayerKeys(null)).toBeNull();
    expect(dropServerOwnedLayerKeys({ version: 3 })).toEqual({ version: 3 });
    expect(dropServerOwnedLayerKeys({ layers: ['x', null] })).toEqual({ layers: ['x', null] });
    // Nothing to drop: the very same object comes back.
    const clean = { version: 3, layers: [{ id: 'a' }] };
    expect(dropServerOwnedLayerKeys(clean)).toBe(clean);
  });
});
