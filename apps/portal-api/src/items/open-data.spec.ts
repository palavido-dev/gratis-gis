// SPDX-License-Identifier: AGPL-3.0-or-later
import { resolveOpenData } from './open-data.js';

const layer = { type: 'data_layer', access: 'public', license: 'CC0-1.0', openData: false };

describe('resolveOpenData', () => {
  it('turns on for a public licensed data layer', () => {
    expect(resolveOpenData({ openData: true }, layer)).toBe(true);
  });
  it('stays off when not asked', () => {
    expect(resolveOpenData({}, layer)).toBe(false);
  });
  it('refuses without a license', () => {
    expect(() => resolveOpenData({ openData: true }, { ...layer, license: null })).toThrow();
    expect(() => resolveOpenData({ openData: true, license: '  ' }, layer)).toThrow();
  });
  it('refuses a layer that is not public', () => {
    expect(() => resolveOpenData({ openData: true }, { ...layer, access: 'org' })).toThrow();
  });
  it('refuses other item types', () => {
    expect(() => resolveOpenData({ openData: true }, { ...layer, type: 'map' })).toThrow();
  });
  it('clears quietly when access leaves public', () => {
    expect(resolveOpenData({ access: 'private' }, { ...layer, openData: true })).toBe(false);
  });
  it('refuses clearing the license while open', () => {
    expect(() => resolveOpenData({ license: null }, { ...layer, openData: true })).toThrow();
  });
});
