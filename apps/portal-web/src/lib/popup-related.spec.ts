// SPDX-License-Identifier: AGPL-3.0-or-later
import { relatedLine } from './popup-related';

describe('relatedLine', () => {
  const link = { sortField: 'logged_at', summaryField: 'action', fkColumn: 'request_gid' };

  it('puts the date first, then the summary', () => {
    const line = relatedLine(
      { logged_at: '2026-12-03T14:15:00.000Z', action: 'Patched with cold mix', request_gid: 'x' },
      link,
      'en-US',
    );
    expect(line).toContain('Patched with cold mix');
    expect(line).toContain('2026');
    expect(line).toContain(' · ');
  });

  it('falls back to the first plain value when no summary is set', () => {
    expect(
      relatedLine({ _created_at: 'x', request_gid: 'g', note: 'Crew on site' }, { fkColumn: 'request_gid' }, 'en-US'),
    ).toBe('Crew on site');
  });

  it('is empty for a record with nothing to say', () => {
    expect(relatedLine({ request_gid: 'g' }, link, 'en-US')).toBe('');
  });
});
