// SPDX-License-Identifier: AGPL-3.0-or-later
import { callbackOrHome, isUsableCallback } from './callback-url';

describe('callbackOrHome', () => {
  it('keeps paths and http(s) addresses, whichever site they name', () => {
    for (const ok of [
      '/',
      '/items/abc?x=1',
      'https://portal.example.org/maps',
      'https://acme.cloud.test/items',
      'http://192.168.1.5:8085/field',
      'https://evil.example/', // NextAuth's own redirect rule sends this to the base address
    ]) {
      expect(callbackOrHome(ok)).toBe(ok);
    }
  });

  it('turns what would crash NextAuth into the home page', () => {
    for (const junk of [
      '123',
      '99999999999999999999999999',
      'not a url',
      '',
      'javascript:alert(1)',
      'data:text/html,x',
      'ftp://example.org/',
      undefined,
      null,
      42,
      'x'.repeat(5000),
    ]) {
      expect(callbackOrHome(junk)).toBe('/');
      expect(isUsableCallback(junk)).toBe(false);
    }
  });
});
