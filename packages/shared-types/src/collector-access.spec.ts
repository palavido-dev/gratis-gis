// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEFAULT_COLLECTOR_ACCESS, isValidCollectorAccess, resolveCollectorAccess } from './collector-access';

describe('collector access', () => {
  it('grants nothing when the setting is absent, so an upgrade widens nothing', () => {
    expect(resolveCollectorAccess({})).toEqual({ canAdd: false, canEdit: false, canDelete: false, rows: 'all' });
    expect(resolveCollectorAccess(null)).toMatchObject({ canAdd: false });
  });
  it('a new collection default is add and edit on everyone\'s records, no delete', () => {
    expect(resolveCollectorAccess({ collectorAccess: DEFAULT_COLLECTOR_ACCESS })).toEqual({ canAdd: true, canEdit: true, canDelete: false, rows: 'all' });
    expect(resolveCollectorAccess({ collectorAccess: {} })).toMatchObject({ canAdd: true, canEdit: true });
  });
  it('none grants nothing', () => {
    expect(resolveCollectorAccess({ collectorAccess: { actions: 'none' } })).toEqual({
      canAdd: false,
      canEdit: false,
      canDelete: false,
      rows: 'all',
    });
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
    expect(resolveCollectorAccess({ collectorAccess: { actions: 'x' } })).toMatchObject({ canAdd: false, canDelete: false });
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
