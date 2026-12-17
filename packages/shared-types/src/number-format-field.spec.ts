// SPDX-License-Identifier: AGPL-3.0-or-later
import { formatFieldNumber, parseLocalizedNumber } from './number-format';

describe('formatFieldNumber', () => {
  it('leaves non-number fields alone', () => {
    expect(formatFieldNumber(5, { type: 'string' }, 'en')).toBeNull();
    expect(formatFieldNumber('abc', { type: 'number' }, 'en')).toBeNull();
    expect(formatFieldNumber(null, { type: 'number' }, 'en')).toBeNull();
  });
  it('keeps every digit and no separator with no settings', () => {
    expect(formatFieldNumber(1234.5678, { type: 'number' }, 'en')).toBe('1234.5678');
    expect(formatFieldNumber(2024, { type: 'number' }, 'pt-BR')).toBe('2024');
  });
  it('uses the viewer language for the decimal mark', () => {
    expect(formatFieldNumber(1234.5, { type: 'number' }, 'pt-BR')).toBe('1234,5');
  });
  it('applies decimals and grouping', () => {
    const f = { type: 'number', display: { decimals: 2, grouping: true } };
    expect(formatFieldNumber(1234.5, f, 'en')).toBe('1,234.50');
    expect(formatFieldNumber('1234.567', f, 'pt-BR')).toBe('1.234,57');
    expect(formatFieldNumber(1234.5, { type: 'number', display: { decimals: 0 } }, 'en')).toBe('1235');
  });
});

describe('parseLocalizedNumber', () => {
  it('reads English', () => {
    expect(parseLocalizedNumber('1,234.56', 'en')).toBe(1234.56);
    expect(parseLocalizedNumber('12.5', 'en')).toBe(12.5);
    expect(parseLocalizedNumber('-3', 'en')).toBe(-3);
  });
  it('reads pt-BR', () => {
    expect(parseLocalizedNumber('1.234,56', 'pt-BR')).toBe(1234.56);
    expect(parseLocalizedNumber('12,5', 'pt-BR')).toBe(12.5);
    expect(parseLocalizedNumber('1.234', 'pt-BR')).toBe(1234);
    expect(parseLocalizedNumber('1.5', 'pt-BR')).toBe(1.5);
  });
  it('reads a leading zero as a decimal, never a thousands group', () => {
    expect(parseLocalizedNumber('0.125', 'pt-BR')).toBe(0.125);
    expect(parseLocalizedNumber('0,125', 'en')).toBe(0.125);
    expect(parseLocalizedNumber('-0,125', 'en')).toBe(-0.125);
  });
  it('refuses text', () => {
    expect(parseLocalizedNumber('abc', 'en')).toBeNull();
    expect(parseLocalizedNumber('', 'en')).toBeNull();
    expect(parseLocalizedNumber('1,2,3', 'en')).toBeNull();
  });
});
