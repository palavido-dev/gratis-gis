// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  collectorAccessOnReassign,
  collectorAccessSetBy,
  stampCollectorAccessProvenance,
} from './collection-provenance.js';

const access = { actions: 'add-edit', rows: 'all' };

describe('collector access provenance', () => {
  it('credits the creator on create and drops a client-sent value', () => {
    const out = stampCollectorAccessProvenance({
      ownerId: 'a',
      editorId: 'a',
      prevData: null,
      nextData: { collectorAccess: access, collectorAccessSetBy: 'someone-else' },
    });
    expect(collectorAccessSetBy(out)).toBe('a');
  });

  it('credits a non-owner who changes the settings', () => {
    const prev = { collectorAccess: access, collectorAccessSetBy: 'owner' };
    const out = stampCollectorAccessProvenance({
      ownerId: 'owner',
      editorId: 'mgr',
      prevData: prev,
      nextData: { collectorAccess: { actions: 'add-edit-delete', rows: 'all' } },
    });
    expect(collectorAccessSetBy(out)).toBe('mgr');
  });

  it('keeps the previous setter when a non-owner saves other data', () => {
    const prev = { collectorAccess: access, collectorAccessSetBy: 'bob', entry: 'map' };
    const out = stampCollectorAccessProvenance({
      ownerId: 'alice',
      editorId: 'mgr',
      prevData: prev,
      nextData: { collectorAccess: access, entry: 'form' },
    });
    expect(collectorAccessSetBy(out)).toBe('bob');
  });

  it('lets the owner take over by saving', () => {
    const prev = { collectorAccess: access, collectorAccessSetBy: 'bob' };
    const out = stampCollectorAccessProvenance({
      ownerId: 'alice',
      editorId: 'alice',
      prevData: prev,
      nextData: { collectorAccess: access },
    });
    expect(collectorAccessSetBy(out)).toBe('alice');
  });

  it('credits an unrecorded collection to the previous owner on reassign', () => {
    expect(collectorAccessSetBy(collectorAccessOnReassign({ collectorAccess: access }, 'bob'))).toBe('bob');
    expect(
      collectorAccessSetBy(collectorAccessOnReassign({ collectorAccessSetBy: 'carol' }, 'bob')),
    ).toBe('carol');
  });
});
