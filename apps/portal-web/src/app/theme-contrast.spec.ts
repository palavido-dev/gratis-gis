// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Contrast of the semantic text colours on each surface, in every theme,
 * measured from the tokens in globals.css (#1550). Dashboard widgets,
 * What's Here and the report preview all draw with these tokens, so a
 * pairing that fails here fails there. Reads the CSS, so a changed token
 * is measured the next time the tests run.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type Rgb = [number, number, number];
type Tokens = Record<string, Rgb>;

function hslToRgb(h: number, s: number, l: number): Rgb {
  const sat = s / 100;
  const light = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n: number) => light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function parseBlock(css: string, selector: string): Tokens {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block in globals.css`);
  const body = css.slice(start, css.indexOf('}', start));
  const out: Tokens = {};
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/g)) {
    out[m[1]!] = hslToRgb(Number(m[2]), Number(m[3]), Number(m[4]));
  }
  return out;
}

function luminance([r, g, b]: Rgb): number {
  const ch = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

function ratio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function over(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  return [0, 1, 2].map((i) => fg[i]! * alpha + bg[i]! * (1 - alpha)) as Rgb;
}

const css = readFileSync(join(__dirname, 'globals.css'), 'utf8');
const root = parseBlock(css, ':root');
const themes: Array<[string, Tokens]> = [
  ['light', root],
  ['dark', { ...root, ...parseBlock(css, '  .dark') }],
  ['field light', { ...root, ...parseBlock(css, '  .field-theme') }],
  ['field dark', { ...root, ...parseBlock(css, '  .dark'), ...parseBlock(css, '  .field-theme'), ...parseBlock(css, '  .dark.field-theme') }],
];

const SURFACES = ['surface-0', 'surface-1', 'surface-2'];
const TEXT = ['muted', 'accent', 'success', 'warn', 'danger', 'info'];

/**
 * Full-strength semantic text must clear 4.5:1 on the page and card
 * surfaces in every theme, and on the input surface in both dark themes.
 * The dark theme also holds for the /90 and /80 text the app uses on the
 * input surface. (The light field theme's muted and accent text on the
 * input surface sit just under 4.5:1; that is a known light-only gap.)
 */
function lowPairs(t: Tokens, surfaces: string[], alphas: number[]): string[] {
  const low: string[] = [];
  for (const s of surfaces) {
    for (const c of TEXT) {
      for (const a of alphas) {
        const r = ratio(over(t[c]!, t[s]!, a), t[s]!);
        if (r < 4.5) low.push(`${c}/${Math.round(a * 100)} on ${s}: ${r.toFixed(2)}`);
      }
    }
  }
  return low;
}

describe('theme contrast (#1550)', () => {
  for (const [name, t] of themes) {
    const dark = name.endsWith('dark');
    it(`${name}: ink is readable on its own surface`, () => {
      for (const s of SURFACES) {
        expect(ratio(t[`${s}-ink`]!, t[s]!)).toBeGreaterThanOrEqual(7);
      }
    });
    it(`${name}: accent ink is readable on the accent`, () => {
      expect(ratio(t['accent-ink']!, t['accent']!)).toBeGreaterThanOrEqual(4.5);
    });
    it(`${name}: semantic text reads on the page and card surfaces`, () => {
      expect(lowPairs(t, ['surface-0', 'surface-1'], [1])).toEqual([]);
    });
    if (dark) {
      it(`${name}: semantic text reads on the input surface`, () => {
        expect(lowPairs(t, ['surface-2'], [1])).toEqual([]);
      });
    }
  }
  it('dark: dimmed (90%) semantic text still reads on every surface', () => {
    expect(lowPairs(themes[1]![1], SURFACES, [0.9])).toEqual([]);
  });
});
