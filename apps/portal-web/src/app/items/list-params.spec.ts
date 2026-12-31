// SPDX-License-Identifier: AGPL-3.0-or-later
import { listParams } from './list-params';

describe('listParams', () => {
  it('pages the scope the server used, not the address', () => {
    // A reader who owns nothing was shown All items with no scope in
    // the address: page 2 must not fall back to My items.
    const page2 = listParams({ scope: 'all', limit: 100, offset: 100 });
    expect(page2.get('mine')).toBeNull();
    expect(page2.get('offset')).toBe('100');
    const page3 = listParams({ scope: 'all', limit: 100, offset: 200 });
    expect(page3.get('mine')).toBeNull();
    expect(page3.get('offset')).toBe('200');
  });
  it('keeps My items as mine, and carries the search text', () => {
    const p = listParams({ scope: 'mine', q: 'bridge', limit: 50, offset: 50 });
    expect(p.get('mine')).toBe('true');
    expect(p.get('q')).toBe('bridge');
  });
});
