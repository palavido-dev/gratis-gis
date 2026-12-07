// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Custom app runtime files must not grow new hard-coded English (#861).
 *
 * A runtime screen is shown to the app's viewers, in their language, so
 * every sentence a viewer can read goes through `t()`. This scans the
 * runtime files for lines of JSX text that sit outside `t()` and
 * compares them with a baseline of the ones that still need moving.
 *
 *  - A new literal fails the test: wrap it in `t()` and add the key to
 *    all five catalogs.
 *  - A baseline literal that is gone also fails, so the baseline only
 *    shrinks: delete the entry when you move the text to a key.
 *
 * The baseline is keyed by text, not line number, so unrelated edits to
 * these files do not disturb it. The scan is a heuristic (a line of
 * capitalised words with no JSX or code characters), good for catching
 * the usual mistake rather than proving every string is translated.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { de } from './messages/de';
import { en } from './messages/en';
import { es } from './messages/es';
import { fr } from './messages/fr';
import { ptBR } from './messages/pt-BR';

const APP = join(__dirname, '..', '..', 'app', 'items', '[id]');

/** Runtime files an app's viewers read. Designer screens are excluded. */
export const RUNTIME_FILES = [
  'custom/runtime-client.tsx',
  'custom/recipe-run-panel.tsx',
  'custom/themed-containers.tsx',
  'custom/map-drawing-overlay.tsx',
  'map/whats-here/whats-here-tool.tsx',
];

const CODE_START =
  /^(import|export|return|case|const|let|var|type|interface|else|function|async|await|throw|if|for|while|switch|new|default|try|catch|yield)\b/;

/** Lines of JSX text outside comments, trimmed, as written. */
export function literalsIn(source: string): string[] {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const out = new Set<string>();
  for (const raw of noBlock.split('\n')) {
    const line = raw.trim();
    if (line.length < 4 || line.startsWith('//')) continue;
    // Text-bearing attributes: aria-label="Close", title="Reset view".
    for (const m of line.matchAll(/\b(?:aria-label|title|placeholder|alt)="([A-Z][^"{}]*[a-z][^"{}]*)"/g)) {
      out.add(`${m[0]}`);
    }
    // The same attributes written as a template literal:
    // aria-label={`Actions for ${name}`}.
    for (const m of line.matchAll(/\b(?:aria-label|title|placeholder|alt)=\{`([A-Z][^`]*[a-z][^`]*)`\}/g)) {
      out.add(`${m[0]}`);
    }
    if (CODE_START.test(line)) continue;
    if (!/^[A-Z][A-Za-z0-9 ,.'’()/:+&!?-]*[A-Za-z0-9.!?)]$/.test(line)) continue;
    // One bare capitalised word is almost always an identifier or an
    // import member; real viewer text has a second word or punctuation.
    if (!/[ .!?]/.test(line)) continue;
    out.add(line);
  }
  return [...out].sort();
}

const BASELINE_PATH = join(__dirname, 'runtime-literals.baseline.json');

// `UPDATE_RUNTIME_LITERALS=1 pnpm test runtime-literals` rewrites the
// baseline from the current files. Use it only to record text that
// cannot move to a key yet; the aim is an empty list.
if (process.env.UPDATE_RUNTIME_LITERALS === '1') {
  const next: Record<string, string[]> = {};
  for (const file of RUNTIME_FILES) {
    next[file] = literalsIn(readFileSync(join(APP, file), 'utf8'));
  }
  writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`);
}

describe('custom app runtime text goes through t() (#861)', () => {
  const base = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, string[]>;
  for (const file of RUNTIME_FILES) {
    it(file, () => {
      const found = literalsIn(readFileSync(join(APP, file), 'utf8'));
      const known = new Set(base[file] ?? []);
      const added = found.filter((l) => !known.has(l));
      const gone = [...known].filter((l) => !found.includes(l));
      expect({ file, addedLiterals: added }).toEqual({ file, addedLiterals: [] });
      expect({ file, baselineEntriesToDelete: gone }).toEqual({
        file,
        baselineEntriesToDelete: [],
      });
    });
  }
});

/**
 * Words that are spelled the same in English and in the other
 * languages, so an identical value there is correct, not a missed
 * translation. Add a word here only when it is genuinely shared.
 */
const SAME_IN_EVERY_LANGUAGE = new Set([
  'CSV',
  'Excel',
  'Format',
  'Lasso',
  'Natural',
  'No',
  'OK',
  'OSM',
  'Pause',
  'Polygon',
  'Source',
  'Visible',
]);

function leaves(node: unknown, prefix: string, out: Map<string, string>): void {
  if (typeof node === 'string') {
    out.set(prefix, node);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) leaves(v, prefix ? `${prefix}.${k}` : k, out);
  }
}

describe('custom app runtime catalogs are translated (#861)', () => {
  const english = new Map<string, string>();
  leaves(en.customRuntime, 'customRuntime', english);
  const locales: Array<[string, unknown]> = [
    ['pt-BR', ptBR],
    ['es', es],
    ['fr', fr],
    ['de', de],
  ];
  for (const [name, catalog] of locales) {
    it(`${name} has no customRuntime value left in English`, () => {
      const own = new Map<string, string>();
      leaves((catalog as { customRuntime?: unknown }).customRuntime, 'customRuntime', own);
      const untranslated = [...english.entries()]
        .filter(([key, text]) => own.get(key) === text && !SAME_IN_EVERY_LANGUAGE.has(text))
        .map(([key]) => key);
      expect({ locale: name, untranslated }).toEqual({ locale: name, untranslated: [] });
    });
    it(`${name} defines every customRuntime key`, () => {
      const own = new Map<string, string>();
      leaves((catalog as { customRuntime?: unknown }).customRuntime, 'customRuntime', own);
      const missing = [...english.keys()].filter((key) => !own.has(key));
      expect({ locale: name, missing }).toEqual({ locale: name, missing: [] });
    });
  }
});
