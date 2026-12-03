// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  DEFAULT_OWN_EDIT_WINDOW,
  addIsoDuration,
  isValidOwnEditWindow,
  ownEditRemainingMs,
  parseIsoDuration,
  resolveOwnEditWindow,
} from './own-edit-window';

describe('own-edit window', () => {
  const start = new Date('2026-12-01T00:00:00Z');

  it('parses the durations a builder can pick', () => {
    expect(parseIsoDuration('P30D')?.days).toBe(30);
    expect(parseIsoDuration('P2W')?.weeks).toBe(2);
    expect(parseIsoDuration('PT36H')?.hours).toBe(36);
    expect(parseIsoDuration('P1M')?.months).toBe(1);
    expect(parseIsoDuration('PT5M')?.minutes).toBe(5);
  });

  it.each(['', 'P', 'PT', '30D', 'P-1D', 'P1.5D', 'P1DT', 'banana', ' ', ' P30D', 'P30D ', 7])(
    'rejects %p',
    (v) => {
      expect(parseIsoDuration(v)).toBeNull();
      expect(isValidOwnEditWindow(v)).toBe(false);
    },
  );

  it('rejects a zero or absurdly long window', () => {
    expect(isValidOwnEditWindow('P0D')).toBe(false);
    expect(isValidOwnEditWindow('P99Y')).toBe(false);
    expect(isValidOwnEditWindow('P1Y')).toBe(true);
  });

  it('adds calendar and exact parts in UTC', () => {
    expect(addIsoDuration(start, 'P30D')?.toISOString()).toBe(
      '2026-12-31T00:00:00.000Z',
    );
    expect(addIsoDuration(start, 'P1M')?.toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
    expect(addIsoDuration(start, 'P1DT12H')?.toISOString()).toBe(
      '2026-12-02T12:00:00.000Z',
    );
  });

  it('clamps the day of month when adding months', () => {
    expect(
      addIsoDuration(new Date('2027-01-31T00:00:00Z'), 'P1M')?.toISOString(),
    ).toBe('2027-02-28T00:00:00.000Z');
  });

  it('resolves absent to the default, null to none, junk to the default', () => {
    expect(resolveOwnEditWindow({})).toBe(DEFAULT_OWN_EDIT_WINDOW);
    expect(resolveOwnEditWindow(null)).toBe(DEFAULT_OWN_EDIT_WINDOW);
    expect(resolveOwnEditWindow({ ownEditWindow: null })).toBeNull();
    expect(resolveOwnEditWindow({ ownEditWindow: 'P7D' })).toBe('P7D');
    expect(resolveOwnEditWindow({ ownEditWindow: 'nope' })).toBe(
      DEFAULT_OWN_EDIT_WINDOW,
    );
  });

  it('measures the time left from the server time, clamped at zero', () => {
    const now = new Date('2026-12-01T10:00:00Z');
    expect(ownEditRemainingMs(start, 'P1D', now)).toBe(14 * 3_600_000);
    expect(ownEditRemainingMs(start.toISOString(), 'PT10H', now)).toBe(0);
    expect(ownEditRemainingMs(start, 'PT1H', now)).toBe(0);
    expect(ownEditRemainingMs(start, null, now)).toBe(0);
  });
});
