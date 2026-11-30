// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  APP_THEMES,
  applyAppThemeTokens,
  isSafeAppThemeToken,
  unsafeAppThemeTokenKeys,
} from './app-themes';

describe('isSafeAppThemeToken', () => {
  it('accepts every built-in preset token', () => {
    for (const theme of Object.values(APP_THEMES)) {
      expect(unsafeAppThemeTokenKeys(theme.tokens)).toEqual([]);
    }
  });

  it('refuses keys that are not --app-* custom properties', () => {
    expect(isSafeAppThemeToken('display', 'none')).toBe(false);
    expect(isSafeAppThemeToken('background-image', 'none')).toBe(false);
    expect(isSafeAppThemeToken('--other', '1')).toBe(false);
  });

  it('refuses values that fetch or break out of their property', () => {
    expect(
      isSafeAppThemeToken('--app-surface-0', '0 0% 100%), url(https://x.example/p.gif'),
    ).toBe(false);
    expect(isSafeAppThemeToken('--app-font', 'url(https://x.example/f.woff)')).toBe(false);
    expect(isSafeAppThemeToken('--app-font', 'image-set("a.png" 1x)')).toBe(false);
    expect(isSafeAppThemeToken('--app-font', '\\75rl(x)')).toBe(false);
    expect(isSafeAppThemeToken('--app-radius', '1px; color: red')).toBe(false);
    expect(isSafeAppThemeToken('--app-radius', 4)).toBe(false);
  });

  it('accepts plain colors, lengths and shadows', () => {
    expect(isSafeAppThemeToken('--app-accent', '239 84% 67%')).toBe(true);
    expect(isSafeAppThemeToken('--app-radius', '0.5rem')).toBe(true);
    expect(
      isSafeAppThemeToken('--app-shadow-card', '0 1px 2px rgba(0, 0, 0, 0.1)'),
    ).toBe(true);
  });
});

describe('applyAppThemeTokens', () => {
  it('sets only the safe tokens', () => {
    const set: Record<string, string> = {};
    const el = { style: { setProperty: (k: string, v: string) => { set[k] = v; } } };
    applyAppThemeTokens(el, {
      '--app-accent': '239 84% 67%',
      '--app-surface-0': '0 0% 100%), url(https://x.example/p.gif',
      display: 'none',
    });
    expect(set).toEqual({ '--app-accent': '239 84% 67%' });
  });
});

/** WCAG relative luminance of a bare "H S% L%" token. */
function luminance(token: string): number {
  const [h = 0, s = 0, l = 0] = token
    .replace(/%/g, '')
    .split(/\s+/)
    .map(Number);
  const sat = s / 100;
  const lig = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(lig, 1 - lig);
  const ch = (n: number) =>
    lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const lin = (c: number) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * lin(ch(0)) + 0.7152 * lin(ch(8)) + 0.0722 * lin(ch(4));
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('header tokens stay readable (#855)', () => {
  for (const [id, theme] of Object.entries(APP_THEMES)) {
    it(`${id}: title and subtitle meet WCAG AA on the header surface`, () => {
      const t = theme.tokens;
      expect(contrast(t['--app-header-ink'], t['--app-header-bg'])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(t['--app-header-muted'], t['--app-header-bg'])).toBeGreaterThanOrEqual(4.5);
    });
  }
});
