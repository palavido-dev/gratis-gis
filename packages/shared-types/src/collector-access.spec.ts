// SPDX-License-Identifier: AGPL-3.0-or-later
import { isValidCollectorAccess, resolveCollectorAccess } from './collector-access';

describe('collector access', () => {
  it('defaults to add and edit on everyone\'s records, no delete', () => {
    expect(resolveCollectorAccess({})).toEqual({ canAdd: true, canEdit: true, canDelete: false, rows: 'all' });
  });
  it('reads each action level', () => {
    expect(resolveCollectorAccess({ collectorAccess: { actions: 'add' } })).toMatchObject({ canEdit: false, canDelete: false });
    expect(resolveCollectorAccess({ collectorAccess: { actions: 'add-edit-delete', rows: 'own' } })).toMatchObject({
      canEdit: true,
      canDelete: true,
      rows: 'own',
    });
  });
  it('falls back to the default for an unreadable value', () => {
    expect(resolveCollectorAccess({ collectorAccess: { actions: 'x' } })).toMatchObject({ canDelete: false, rows: 'all' });
    expect(resolveCollectorAccess({ collectorAccess: 'all' })).toMatchObject({ canDelete: false });
  });
  it('validates', () => {
    expect(isValidCollectorAccess({})).toBe(true);
    expect(isValidCollectorAccess({ actions: 'add', rows: 'own' })).toBe(true);
    expect(isValidCollectorAccess({ actions: 'add', extra: 1 })).toBe(false);
    expect(isValidCollectorAccess(null)).toBe(false);
    expect(isValidCollectorAccess([])).toBe(false);
  });
});
