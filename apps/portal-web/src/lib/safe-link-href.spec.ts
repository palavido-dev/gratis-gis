// SPDX-License-Identifier: AGPL-3.0-or-later
import { safeLinkHref } from './safe-link-href';

describe('safeLinkHref', () => {
  it('keeps web addresses', () => {
    expect(safeLinkHref('https://example.org/a')).toBe('https://example.org/a');
  });
  it('keeps paths on this site', () => {
    expect(safeLinkHref('/open')).toBe('/open');
    expect(safeLinkHref(' /items/abc/viewer/run ')).toBe('/items/abc/viewer/run');
  });
  it('refuses other schemes, protocol-relative and odd paths', () => {
    expect(safeLinkHref('javascript:alert(1)')).toBeNull();
    expect(safeLinkHref('//evil.example/x')).toBeNull();
    expect(safeLinkHref('/\\evil.example')).toBeNull();
    expect(safeLinkHref('data:text/html,hi')).toBeNull();
    expect(safeLinkHref('relative/path')).toBeNull();
    expect(safeLinkHref('')).toBeNull();
  });
});
