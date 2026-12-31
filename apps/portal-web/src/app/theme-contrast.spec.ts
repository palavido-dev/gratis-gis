// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Contrast of the semantic text colours on each surface, in every theme,
 * measured from the tokens in globals.css (#1550). Dashboard widgets,
 * What's Here and the report preview all draw with these tokens, so a
 * pairing that fails here fails there. Reads the CSS, so a changed token
 * is measured the next time the tests run.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ENTITY_BADGE_PALETTE } from '@gratis-gis/ui';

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
 * Full-strength semantic text must clear 4.5:1 on every surface in every
 * theme (the field theme is read outdoors). The dark theme also holds for
 * the 90% and 80% dimmed text the app uses.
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
    it(`${name}: ink is readable on its own surface`, () => {
      for (const s of SURFACES) {
        expect(ratio(t[`${s}-ink`]!, t[s]!)).toBeGreaterThanOrEqual(7);
      }
    });
    it(`${name}: accent ink is readable on the accent`, () => {
      expect(ratio(t['accent-ink']!, t['accent']!)).toBeGreaterThanOrEqual(4.5);
    });
    it(`${name}: text on a solid danger button reads`, () => {
      expect(ratio(t['danger-ink']!, t['danger']!)).toBeGreaterThanOrEqual(4.5);
    });
    it(`${name}: semantic text reads on every surface`, () => {
      expect(lowPairs(t, SURFACES, [1])).toEqual([]);
    });
  }
  it('dark: dimmed (90% and 80%) semantic text still reads on every surface', () => {
    expect(lowPairs(themes[1]![1], SURFACES, [0.9, 0.8])).toEqual([]);
  });
});

describe('field edge (#1550)', () => {
  for (const [name, t] of themes) {
    it(`${name}: the edge of a text field is 3:1 on every surface`, () => {
      const low = SURFACES.filter((s) => ratio(t['field-border']!, t[s]!) < 3);
      expect(low).toEqual([]);
    });
  }
});

describe('tinted chips (#1550)', () => {
  // A chip written as `bg-<colour>/15 text-<colour>` (item type pills, status badges).
  for (const [name, t] of themes) {
    it(`${name}: each colour reads on its own 15% tint over every surface`, () => {
      const low: string[] = [];
      for (const s of SURFACES) {
        for (const c of ['accent', 'success', 'warn', 'danger', 'info']) {
          const r = ratio(t[c]!, over(t[c]!, t[s]!, 0.15));
          if (r < 4.5) low.push(`${c} on ${c}/15 over ${s}: ${r.toFixed(2)}`);
        }
      }
      expect(low).toEqual([]);
    });
  }
});

describe('entity badge initials (#1550)', () => {
  const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
  it('every palette pair reads at 4.5:1', () => {
    const low = ENTITY_BADGE_PALETTE.filter(([bg, fg]) => ratio(hex(fg), hex(bg)) < 4.5);
    expect(low).toEqual([]);
  });
});

describe('solid accent buttons (#1550)', () => {
  // Accent is a light teal in the dark themes, so white text on it is about 1.7:1. A solid accent surface takes
  // the accent's own ink (`text-accent-foreground`), which is white in the light themes and dark in the dark ones.
  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return e.name === 'node_modules' ? [] : sources(path);
      return /\.tsx$/.test(e.name) && !/\.spec\./.test(e.name) ? [path] : [];
    });
  }
  it('no element is bg-accent with text-white', () => {
    const solidAccent = /(?<![:\w-])bg-accent(?![/\w-])/;
    const white = /(?<![:\w-])text-white(?![/\w-])/;
    const offenders: string[] = [];
    for (const file of sources(join(__dirname, '..'))) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (solidAccent.test(line) && white.test(line)) offenders.push(`${file.slice(file.indexOf('src/'))}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
