// SPDX-License-Identifier: AGPL-3.0-or-later
import { fromLocalInputValue, toLocalInputValue } from './local-datetime';

describe('local-datetime', () => {
  it('stamps the device offset and reads it back unchanged', () => {
    const stored = fromLocalInputValue('2026-12-06T14:40');
    expect(stored).toMatch(/^2026-12-06T14:40:00[+-]\d{2}:\d{2}$/);
    expect(toLocalInputValue(stored)).toBe('2026-12-06T14:40');
  });

  it('shows an offset value in the viewer zone', () => {
    const shown = toLocalInputValue('2026-12-06T19:40:00Z');
    const d = new Date('2026-12-06T19:40:00Z');
    const p = (n: number) => String(n).padStart(2, '0');
    expect(shown).toBe(
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`,
    );
  });

  it('shows a value with no offset as written', () => {
    expect(toLocalInputValue('2026-12-06T14:40')).toBe('2026-12-06T14:40');
  });

  it('shows a bare day as that day at midnight', () => {
    expect(toLocalInputValue('2026-11-30')).toBe('2026-11-30T00:00');
  });

  it('returns blanks for empty and bad input', () => {
    expect(toLocalInputValue(null)).toBe('');
    expect(toLocalInputValue('nonsense')).toBe('');
    expect(fromLocalInputValue('')).toBeNull();
  });
});

import { formatTimedValue } from './local-datetime';

describe('formatTimedValue', () => {
  it('formats an offset value and leaves everything else alone', () => {
    const out = formatTimedValue('2026-12-06T19:40:00Z', 'en');
    expect(out).toContain('2026');
    expect(out).toMatch(/\d{1,2}:\d{2}/);
    expect(formatTimedValue('2026-12-06', 'en')).toBeNull();
    expect(formatTimedValue('2026-12-06T14:40', 'en')).toBeNull();
    expect(formatTimedValue('hello', 'en')).toBeNull();
    expect(formatTimedValue(5, 'en')).toBeNull();
  });
});

describe('midnight UTC values', () => {
  it('shows the day, not the evening before, and no time', () => {
    const out = formatTimedValue('2026-12-06T00:00:00.000Z', 'en', { dateStyle: 'medium', timeStyle: 'short' });
    expect(out).toBe('Dec 6, 2026');
  });

  it('keeps the time on a 4 PM Pacific value, which is midnight UTC as a moment', () => {
    const out = formatTimedValue('2026-12-06T16:00:00-08:00', 'en');
    expect(out).toMatch(/\d{1,2}:\d{2}/);
  });
});
