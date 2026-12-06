// SPDX-License-Identifier: AGPL-3.0-or-later
import { orderRelatedRows, relatedAddName, relatedSummaryText } from './field-related';

const row = (id: string, properties: Record<string, unknown>, pending = false) => ({
  id,
  properties,
  ...(pending ? { _pending: true } : {}),
});

describe('orderRelatedRows', () => {
  it('puts rows waiting on this device first, then newest by the sort field', () => {
    const rows = [
      row('a', { visited: '2026-11-01' }),
      row('b', { visited: '2026-11-30' }),
      row('p', { visited: '2026-01-01' }, true),
      row('c', {}),
    ];
    expect(orderRelatedRows(rows, 'visited').map((r) => r.id)).toEqual(['p', 'b', 'a', 'c']);
  });

  it('falls back to created time without a sort field, and leaves the input alone', () => {
    const rows = [row('old', { _created_at: '2026-10-01T00:00:00Z' }), row('new', { _created_at: '2026-12-01T00:00:00Z' })];
    expect(orderRelatedRows(rows, undefined).map((r) => r.id)).toEqual(['new', 'old']);
    expect(rows[0]!.id).toBe('old');
  });
});

describe('relatedSummaryText', () => {
  it('is null without a summary field or a value', () => {
    expect(relatedSummaryText(row('a', { n: 1 }), undefined, 'en')).toBeNull();
    expect(relatedSummaryText(row('a', { n: '' }), 'n', 'en')).toBeNull();
  });

  it('shows plain values as written and a date with a time in local time', () => {
    expect(relatedSummaryText(row('a', { d: '2026-11-30' }), 'd', 'en')).toBe('2026-11-30');
    expect(relatedSummaryText(row('a', { n: 7.5 }), 'n', 'en')).toBe('7.5');
    const text = relatedSummaryText(row('a', { t: '2026-11-30T14:40:00Z' }), 't', 'en-US');
    expect(text).toMatch(/2026/);
    expect(text).not.toContain('T14');
  });
});

describe('relatedAddName', () => {
  it('reads as a noun after "Add", except in German and for acronyms', () => {
    expect(relatedAddName('Sampling visit', 'en')).toBe('sampling visit');
    expect(relatedAddName('Lithic raw material', 'fr')).toBe('lithic raw material');
    expect(relatedAddName('Probenahme', 'de')).toBe('Probenahme');
    expect(relatedAddName('NPDES sample', 'en')).toBe('NPDES sample');
    expect(relatedAddName('A', 'en')).toBe('a');
  });
});
