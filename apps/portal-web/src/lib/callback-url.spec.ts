// SPDX-License-Identifier: AGPL-3.0-or-later
import { callbackOrHome, sameSiteCallback } from './callback-url';

const site = 'https://portal.example.org';

describe('callbackOrHome', () => {
  it('keeps a path on this site', () => {
    expect(callbackOrHome('/items/abc?x=1', site)).toBe('/items/abc?x=1');
    expect(callbackOrHome('/', site)).toBe('/');
  });

  it('keeps a full address on this site', () => {
    expect(callbackOrHome(`${site}/maps`, site)).toBe(`${site}/maps`);
  });

  it('turns junk into the home page instead of failing', () => {
    for (const junk of [
      '123',
      '99999999999999999999999999',
      'not a url',
      '',
      undefined,
      null,
      42,
      'x'.repeat(5000),
    ]) {
      expect(callbackOrHome(junk, site)).toBe('/');
    }
  });

  it('never leaves the site', () => {
    for (const evil of [
      'https://evil.example/',
      '//evil.example/',
      '///evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      'javascript:alert(1)',
      'data:text/html,x',
      'https://portal.example.org.evil.example/',
      `${site}@evil.example/`,
      '/\t/evil.example',
      'http://portal.example.org/',
    ]) {
      expect(sameSiteCallback(evil, site)).toBeNull();
    }
  });
});
