// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  ADMIN_EXPORT_PATH,
  MY_EXPORTS_PATH,
  buildStartBody,
  pageAllowedWhenSuspended,
  progressPercent,
  rowsForScope,
  serverMessage,
  type OrgExportRow,
} from './org-export-ui';

function row(over: Partial<OrgExportRow>): OrgExportRow {
  return {
    id: 'x',
    scope: 'org',
    formats: ['geojson'],
    status: 'ready',
    progress: { done: 0, total: 0, note: null },
    sizeBytes: null,
    error: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    finishedAt: null,
    expiresAt: null,
    ...over,
  };
}

describe('org export page rules', () => {
  it('lets a suspended organization reach the admin export page and nothing else', () => {
    expect(pageAllowedWhenSuspended(ADMIN_EXPORT_PATH)).toBe(true);
    expect(pageAllowedWhenSuspended(`${ADMIN_EXPORT_PATH}/`)).toBe(true);
    // Members cannot export while suspended, so their page is not let through.
    expect(pageAllowedWhenSuspended(MY_EXPORTS_PATH)).toBe(false);
    expect(pageAllowedWhenSuspended('/admin')).toBe(false);
    expect(pageAllowedWhenSuspended('/admin/export-secrets')).toBe(false);
    expect(pageAllowedWhenSuspended('/items')).toBe(false);
    expect(pageAllowedWhenSuspended(null)).toBe(false);
  });

  it('keeps the archive on its own and orders chosen formats', () => {
    expect(buildStartBody('org', 'archive', ['geojson'])).toEqual({
      scope: 'org',
      formats: ['archive'],
    });
    expect(buildStartBody('user', 'archive', [])).toBeNull();
    expect(buildStartBody('user', 'layers', ['csv', 'geojson', 'bogus'])).toEqual({
      scope: 'user',
      formats: ['geojson', 'csv'],
    });
    expect(buildStartBody('org', 'layers', [])).toBeNull();
  });

  it('shows an admin only the org exports on the admin page', () => {
    const rows = [
      row({ id: 'a', scope: 'user', createdAt: '2026-11-03T00:00:00.000Z' }),
      row({ id: 'b', scope: 'org', createdAt: '2026-11-01T00:00:00.000Z' }),
      row({ id: 'c', scope: 'org', createdAt: '2026-11-02T00:00:00.000Z' }),
    ];
    expect(rowsForScope(rows, 'org').map((r) => r.id)).toEqual(['c', 'b']);
    expect(rowsForScope(rows, 'user').map((r) => r.id)).toEqual(['a']);
  });

  it('computes progress, and says nothing until the total is known', () => {
    expect(progressPercent(row({ progress: { done: 1, total: 4, note: null } }))).toBe(25);
    expect(progressPercent(row({ progress: { done: 9, total: 4, note: null } }))).toBe(100);
    expect(progressPercent(row({ progress: { done: 0, total: 0, note: null } }))).toBeNull();
  });

  it('reads the API sentence from an error body', () => {
    expect(serverMessage({ message: 'Another export of yours is still running.' })).toMatch(
      /still running/,
    );
    expect(serverMessage({ message: ['first', 'second'] })).toBe('first');
    expect(serverMessage(null)).toBeNull();
    expect(serverMessage({ message: '' })).toBeNull();
  });
});
