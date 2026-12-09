// SPDX-License-Identifier: AGPL-3.0-or-later
import { safeNextPath } from './cookies';

describe('safeNextPath', () => {
  it('keeps plain relative paths', () => {
    expect(safeNextPath('/items/abc?tab=data')).toBe('/items/abc?tab=data');
    expect(safeNextPath('/')).toBe('/');
  });
  it('drops anything that could leave the host', () => {
    for (const v of [
      '//evil.example',
      'https://evil.example/',
      '/\\evil.example',
      'items',
      '',
      '/a\nb',
      '/a\u0000b',
    ]) {
      expect(safeNextPath(v)).toBeUndefined();
    }
    expect(safeNextPath(undefined)).toBeUndefined();
    expect(safeNextPath(42)).toBeUndefined();
  });
  it('drops the sign-in pages themselves and very long values', () => {
    expect(safeNextPath('/signin')).toBeUndefined();
    expect(safeNextPath('/signin/custom?x=1')).toBeUndefined();
    expect(safeNextPath('/api/custom-signin/finish?code=x')).toBeUndefined();
    expect(safeNextPath('/' + 'a'.repeat(600))).toBeUndefined();
  });
});
