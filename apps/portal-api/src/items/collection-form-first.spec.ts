// SPDX-License-Identifier: AGPL-3.0-or-later
import { assertRenderSafeData } from './items.service.js';
import { extractDependencies } from './dependency-extractor.js';
import { collectionWriteGrant } from '../data-layer/collection-grant.js';
import type { AuthUser } from '../auth/auth-sync.service.js';

// Exactly what the New collection page sends when someone picks a form.
const FORM = '60000000-0000-4000-8000-000000000001';
const LAYER = '60000000-0000-4000-8000-000000000002';
const DC = '60000000-0000-4000-8000-000000000003';
const ORG = 'org-1';
const WIZARD_DATA = {
  version: 1,
  entry: 'form',
  targets: [{ dataLayerId: LAYER, layerKey: 'submissions' }],
  formBindings: { submissions: { formItemId: FORM } },
  layerForms: { [`${LAYER}|submissions`]: { formItemId: FORM } },
};

describe('a collection created from the New collection page with a form', () => {
  it('is accepted as saved data', () => {
    expect(() => assertRenderSafeData('data_collection', WIZARD_DATA)).not.toThrow();
  });

  it('depends on the chosen form and the form\'s Submissions layer', () => {
    const { itemIds } = extractDependencies({ type: 'data_collection' as const, data: WIZARD_DATA });
    expect([...itemIds].sort()).toEqual([FORM, LAYER].sort());
  });

  it('lets a collector add to the form\'s Submissions table', async () => {
    const dc = {
      id: DC,
      ownerId: 'owner',
      orgId: ORG,
      type: 'data_collection',
      data: { ...WIZARD_DATA, collectorAccess: { actions: 'add-edit', rows: 'all' } },
      shares: [],
    };
    const layer = {
      id: LAYER,
      type: 'data_layer',
      tags: ['form-paired'],
      orgId: ORG,
      data: { version: 3, layers: [{ id: 'submissions', geometryType: null, editingEnabled: false }] },
      shares: [],
    };
    const owner = { id: 'owner', orgId: ORG } as AuthUser;
    const user = { id: 'u', orgId: ORG } as AuthUser;
    const d = {
      items: {
        get: jest.fn(async (_w: AuthUser, id: string) => (id === DC ? dc : layer)),
        assertCanEditData: jest.fn(async () => undefined),
      },
      prisma: { item: { findFirst: jest.fn(async () => null) } },
      sharing: {
        canCollectThrough: jest.fn(() => true),
        collectionReach: jest.fn(async () => ({ userId: 'u', rowScope: 'all', geoLimit: null })),
        featureScopeFor: jest.fn(async (w: AuthUser) => ({ userId: w.id, rowScope: 'all', geoLimit: null })),
      },
      principalFor: jest.fn(async () => owner),
    };
    const run = (op: Parameters<typeof collectionWriteGrant>[5]) =>
      collectionWriteGrant(d as never, user, DC, LAYER, 'submissions', op);
    await expect(run('create')).resolves.not.toBeNull();
    await expect(run('attach')).resolves.not.toBeNull();
  });
});
