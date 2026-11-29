// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  autoAreaUnit,
  formatAreaAuto,
  formatAreaExact,
  systemForLocale,
} from './area-format';

describe('systemForLocale', () => {
  it.each([
    ['en-US', 'imperial'],
    ['en', 'imperial'],
    ['pt-BR', 'metric'],
    ['pt', 'metric'],
    ['es', 'metric'],
    ['fr', 'metric'],
    ['de', 'metric'],
    ['en-GB', 'metric'],
    ['en-CA', 'metric'],
    ['', 'metric'],
    ['not a locale', 'metric'],
  ])('%s reads as %s', (tag, expected) => {
    expect(systemForLocale(tag)).toBe(expected);
  });
});

describe('autoAreaUnit', () => {
  it('steps up through the metric units', () => {
    expect(autoAreaUnit(900, 'metric')).toBe('square-meters');
    expect(autoAreaUnit(10_000, 'metric')).toBe('hectares');
    expect(autoAreaUnit(999_999, 'metric')).toBe('hectares');
    expect(autoAreaUnit(1_840_880.8, 'metric')).toBe('square-kilometers');
  });
  it('steps up through the imperial units', () => {
    expect(autoAreaUnit(100, 'imperial')).toBe('square-feet');
    expect(autoAreaUnit(4046.86, 'imperial')).toBe('acres');
    expect(autoAreaUnit(1_294_993, 'imperial')).toBe('acres');
    expect(autoAreaUnit(1_294_995, 'imperial')).toBe('square-miles');
  });
  it('treats bad input as empty', () => {
    expect(autoAreaUnit(Number.NaN, 'metric')).toBe('square-meters');
    expect(autoAreaUnit(-5, 'imperial')).toBe('square-feet');
  });
});

describe('formatAreaAuto', () => {
  it('reads 1.84 million m² as km² in pt-BR and mi² in en-US imperial', () => {
    expect(formatAreaAuto(1_840_880.8, 'metric', 'pt-BR')).toBe('1,84 km²');
    expect(formatAreaAuto(1_840_880.8, 'imperial', 'en-US')).toBe('0.71 mi²');
  });
  it('groups thousands for the locale', () => {
    expect(formatAreaAuto(250, 'metric', 'en')).toBe('250 m²');
    expect(formatAreaAuto(12_345_678_900, 'metric', 'de')).toBe('12.346 km²');
  });
  it('formats zero and bad values as zero', () => {
    expect(formatAreaAuto(0, 'metric', 'en')).toBe('0 m²');
    expect(formatAreaAuto(Number.NaN, 'imperial', 'en')).toBe('0 ft²');
  });
});

describe('formatAreaExact', () => {
  it('keeps the exact square metres', () => {
    expect(formatAreaExact(1_840_880.8, 'en')).toBe('1,840,880.8 m²');
    expect(formatAreaExact(1_840_880.8, 'pt-BR')).toBe('1.840.880,8 m²');
  });
});
