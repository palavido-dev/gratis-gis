// SPDX-License-Identifier: AGPL-3.0-or-later
import { showPublicTestingBanner } from './seo';

describe('showPublicTestingBanner', () => {
  it('shows for an anonymous visitor on a public test instance', () => {
    expect(showPublicTestingBanner(true, false)).toBe(true);
  });
  it('hides for a signed-in visitor', () => {
    expect(showPublicTestingBanner(true, true)).toBe(false);
  });
  it('never shows on an ordinary install', () => {
    expect(showPublicTestingBanner(false, false)).toBe(false);
    expect(showPublicTestingBanner(false, true)).toBe(false);
  });
});
