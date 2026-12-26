// SPDX-License-Identifier: AGPL-3.0-or-later

/** WCAG relative luminance of a `#rrggbb` colour; null when it is not one. */
function luminance(hex: string): number | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

/**
 * Text colour for words drawn on a chip of an arbitrary colour: white or
 * near-black, whichever has the higher contrast. White on a mid-tone such
 * as the presence orange was 2.8:1 (#1550). A colour that is not `#rrggbb`
 * keeps white, as before.
 */
export function inkOnColor(background: string): '#ffffff' | '#111827' {
  const lum = luminance(background);
  if (lum === null) return '#ffffff';
  const white = 1.05 / (lum + 0.05);
  const dark = (lum + 0.05) / (0.0087 + 0.05);
  return white >= dark ? '#ffffff' : '#111827';
}
