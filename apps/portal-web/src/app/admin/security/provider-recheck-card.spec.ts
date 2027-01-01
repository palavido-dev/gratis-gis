// SPDX-License-Identifier: AGPL-3.0-or-later

import { agoUnit, ago, healthOf, type ProviderRecheckState } from './provider-recheck-card';

const base: ProviderRecheckState = {
  enabled: true,
  limitHours: 72,
  defaultLimitHours: 72,
  minLimitHours: 12,
  maxLimitHours: 336,
  hasClientSecret: true,
  forcedByOperator: null,
  people: {},
  lastGoodAnswerAt: null,
  lastAttemptAt: null,
};
const now = Date.parse('2026-12-27T12:00:00Z');
const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();

describe('provider recheck card helpers', () => {
  it('says how long ago', () => {
    expect(ago(minutesAgo(5), now)).toEqual({ minutes: 5 });
    expect(ago(null, now)).toBeNull();
    expect(ago('nonsense', now)).toBeNull();
  });
  it('turns amber after 15 minutes and red after an hour, only while on', () => {
    expect(healthOf({ ...base, lastGoodAnswerAt: minutesAgo(2) }, now)).toBe('ok');
    expect(healthOf({ ...base, lastGoodAnswerAt: minutesAgo(20) }, now)).toBe('amber');
    expect(healthOf({ ...base, lastGoodAnswerAt: minutesAgo(90) }, now)).toBe('red');
    expect(healthOf({ ...base, enabled: false, lastGoodAnswerAt: minutesAgo(90) }, now)).toBe('none');
    expect(healthOf({ ...base, lastGoodAnswerAt: null, lastAttemptAt: null }, now)).toBe('none');
    expect(healthOf({ ...base, lastGoodAnswerAt: minutesAgo(2), problemPeople: 2 }, now)).toBe('amber');
    // Tried but never a good answer: red, not neutral.
    expect(healthOf({ ...base, lastGoodAnswerAt: null, lastAttemptAt: minutesAgo(3) }, now)).toBe('red');
    expect(healthOf({ ...base, enabled: false, lastGoodAnswerAt: null, lastAttemptAt: minutesAgo(3) }, now)).toBe('none');
  });
});

describe('agoUnit', () => {
  it('turns minutes into hours and days', () => {
    expect(agoUnit(5)).toEqual({ key: 'rcAgoMin', n: 5 });
    expect(agoUnit(119)).toEqual({ key: 'rcAgoMin', n: 119 });
    expect(agoUnit(607)).toEqual({ key: 'rcAgoHours', n: 10 });
    expect(agoUnit(3 * 1440)).toEqual({ key: 'rcAgoDays', n: 3 });
  });
});
