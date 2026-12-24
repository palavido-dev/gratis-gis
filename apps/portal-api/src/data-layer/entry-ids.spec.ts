// SPDX-License-Identifier: AGPL-3.0-or-later
import { cleanEntryProperties, stripEntryIds } from './entry-ids.js';

describe('entry ids', () => {
  it('removes _eid at every depth and keeps the answers', () => {
    const out = cleanEntryProperties({
      title: 'Site',
      visits: [
        { _eid: 'aaa', note: 'x', photo: [{ key: 'k' }] },
        { _eid: 'bbb', note: 'y', inner: [{ _eid: 'ccc', n: 1 }] },
      ],
    });
    expect(out).toEqual({
      title: 'Site',
      visits: [{ note: 'x', photo: [{ key: 'k' }] }, { note: 'y', inner: [{ n: 1 }] }],
    });
  });

  it('leaves a record without ids exactly as it is', () => {
    const p = { a: 1, b: [1, 2], c: { d: null } };
    expect(cleanEntryProperties(p)).toEqual(p);
    expect(cleanEntryProperties(undefined)).toBeUndefined();
    expect(stripEntryIds('text')).toBe('text');
  });

  it('refuses a property named like an entry file key', () => {
    expect(() => cleanEntryProperties({ 'visits[~3f9a].photo': [] })).toThrow(/entry of a repeating group/);
  });
});

it('keeps a key named __proto__ as plain data and never changes the prototype', () => {
  const input = JSON.parse('{"a":[{"_eid":"x","__proto__":{"polluted":true}}]}') as Record<string, unknown>;
  const out = stripEntryIds(input) as { a: Array<Record<string, unknown>> };
  expect(Object.getPrototypeOf(out.a[0])).toBe(Object.prototype);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(Object.keys(out.a[0]!)).toEqual(['__proto__']);
});
