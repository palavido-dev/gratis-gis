// SPDX-License-Identifier: AGPL-3.0-or-later
import { headerLogoUrl, isThemedHeader, pageTabClasses } from './app-header-style';

describe('app header look (#855)', () => {
  it('keeps apps saved before the option existed on the plain surface', () => {
    expect(isThemedHeader(undefined)).toBe(false);
    expect(isThemedHeader({ title: 'Parks' })).toBe(false);
    expect(isThemedHeader({ themed: false })).toBe(false);
    expect(pageTabClasses(false).nav).toContain('--app-surface-1');
    expect(pageTabClasses(false).nav).not.toContain('--app-header');
  });

  it('uses the header tokens only when asked and the bar is shown', () => {
    expect(isThemedHeader({ themed: true })).toBe(true);
    expect(isThemedHeader({ themed: true, show: false })).toBe(false);
    const themed = pageTabClasses(true);
    expect(themed.nav).toContain('--app-header-bg');
    expect(themed.nav).toContain('--app-header-border');
    expect(themed.tab(true)).toContain('--app-header-ink');
    expect(themed.tab(false)).toContain('--app-header-muted');
    expect(themed.underline).toContain('--app-header-ink');
  });

  it('resolves the logo from an external URL or a file item with a cached URL', () => {
    expect(headerLogoUrl({})).toBeNull();
    expect(
      headerLogoUrl({ logo: { asset: { kind: 'external-url', url: 'https://x.example/l.png' } } }),
    ).toBe('https://x.example/l.png');
    expect(
      headerLogoUrl({
        logo: { asset: { kind: 'file-item', itemId: 'a', cachedUrl: '/files/a.png' } },
      }),
    ).toBe('/files/a.png');
    expect(headerLogoUrl({ logo: { asset: { kind: 'file-item', itemId: 'a' } } })).toBeNull();
  });
});
