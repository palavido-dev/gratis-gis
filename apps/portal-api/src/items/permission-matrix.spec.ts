// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Item, ItemShare } from '@prisma/client';
import { ITEM_TYPES, itemTypeTakesEditShare } from '@gratis-gis/shared-types';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { SharingService } from './sharing.service.js';

/**
 * The permission matrix, every item type against every way of holding
 * the item. It exists so the rule cannot drift:
 *
 *   - Changing an item's settings, schema or configuration needs the
 *     owner, an org admin, or a Manage share (the `admin` tier).
 *   - An edit share covers a data layer's records only.
 *   - Deleting, reassigning and sharing stay with owner and org admin.
 *
 * Route-level checks (ItemsService.update, share, the feature routes)
 * are built on these four answers, so a new route that uses them
 * inherits the matrix.
 */

const sharing = new SharingService(
  undefined as unknown as ConstructorParameters<typeof SharingService>[0],
  new PolicyService(),
);

const user = (over: Partial<AuthUser> = {}): AuthUser =>
  ({
    id: 'u-1',
    orgId: 'org-1',
    orgSlug: 'org-1',
    username: 'pat',
    email: 'pat@example.com',
    orgRole: 'contributor',
    groupIds: ['g-1'],
    capabilities: new Set(),
    ...over,
  }) as AuthUser;

const item = (type: string, over: Partial<Item> = {}): Item =>
  ({
    id: 'i-1',
    orgId: 'org-1',
    ownerId: 'owner-1',
    type,
    title: 't',
    description: '',
    tags: [],
    data: {},
    access: 'private',
    bbox: [],
    ...over,
  }) as unknown as Item;

const share = (permission: string, over: Partial<ItemShare> = {}): ItemShare =>
  ({
    itemId: 'i-1',
    principalType: 'user',
    principalId: 'u-1',
    permission,
    expiresAt: null,
    ...over,
  }) as unknown as ItemShare;

type Holder = {
  name: string;
  who: AuthUser;
  access?: Item['access'];
  shares: ItemShare[];
  configure: boolean;
  /** Edit a data layer's records. */
  data: boolean;
  /** Delete, reassign, share. */
  own: boolean;
};

const holders: Holder[] = [
  { name: 'owner', who: user({ id: 'owner-1' }), shares: [], configure: true, data: true, own: true },
  { name: 'org admin', who: user({ orgRole: 'admin' }), shares: [], configure: true, data: true, own: true },
  { name: 'org member on an org-wide item', who: user(), access: 'org', shares: [], configure: false, data: false, own: false },
  { name: 'view share', who: user(), shares: [share('view')], configure: false, data: false, own: false },
  { name: 'download share', who: user(), shares: [share('download')], configure: false, data: false, own: false },
  { name: 'edit share', who: user(), shares: [share('edit')], configure: false, data: true, own: false },
  { name: 'Manage share', who: user(), shares: [share('admin')], configure: true, data: true, own: false },
  { name: 'Manage share through a group', who: user(), shares: [share('admin', { principalType: 'group', principalId: 'g-1' })], configure: true, data: true, own: false },
  { name: 'Manage share for someone else', who: user(), shares: [share('admin', { principalId: 'u-2' })], configure: false, data: false, own: false },
  { name: 'expired Manage share', who: user(), shares: [share('admin', { expiresAt: new Date('2020-01-01') })], configure: false, data: false, own: false },
  { name: 'admin of another org', who: user({ orgId: 'org-2', orgRole: 'admin' }), shares: [], configure: false, data: false, own: false },
];

describe('permission matrix', () => {
  for (const type of ITEM_TYPES) {
    describe(type, () => {
      for (const h of holders) {
        it(`${h.name}: configure ${h.configure}, records ${h.data && type === 'data_layer'}, delete/share ${h.own}`, () => {
          const it_ = item(type, h.access ? { access: h.access } : {});
          expect(sharing.canConfigure(h.who, it_, h.shares)).toBe(h.configure);
          expect((type === 'data_layer' && sharing.canEdit(h.who, it_, h.shares))).toBe(h.data && type === 'data_layer');
          expect(sharing.canAdmin(h.who, it_)).toBe(h.own);
        });
      }
    });
  }

  it('offers an edit-data share only on data layers', () => {
    for (const type of ITEM_TYPES) {
      expect(itemTypeTakesEditShare(type)).toBe(type === 'data_layer');
    }
  });
});
