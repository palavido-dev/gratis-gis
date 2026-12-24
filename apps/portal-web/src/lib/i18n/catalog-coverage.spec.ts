// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Every key in the English catalog must exist in de, es, fr and pt-BR (#1898).
 *
 * The non-English catalogs are `Partial`, so the type check never notices a
 * key that only English has, and the screen shows English text in that
 * language. This compares the key lists and holds the keys that are still
 * missing in a baseline file.
 *
 *  - A new key that is missing in a language fails the test: add it to all
 *    five catalogs.
 *  - A baseline key that now exists also fails, so the baseline only
 *    shrinks: delete the entry when you translate the key.
 *
 * To rewrite the baseline after translating, run
 * `UPDATE_CATALOG_BASELINE=1 pnpm --filter portal-web test catalog-coverage`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { de } from './messages/de';
import { en } from './messages/en';
import { es } from './messages/es';
import { fr } from './messages/fr';
import { ptBR } from './messages/pt-BR';

const BASELINE = join(__dirname, 'catalog-coverage.baseline.json');

function flatten(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    child && typeof child === 'object' ? flatten(child, `${prefix}${key}.`) : [`${prefix}${key}`],
  );
}

const CATALOGS: Record<string, unknown> = { de, es, fr, 'pt-BR': ptBR };

function missingKeys(): Record<string, string[]> {
  const english = flatten(en);
  const out: Record<string, string[]> = {};
  for (const [locale, catalog] of Object.entries(CATALOGS)) {
    const have = new Set(flatten(catalog));
    out[locale] = english.filter((key) => !have.has(key));
  }
  return out;
}

describe('catalog coverage', () => {
  const missing = missingKeys();
  if (process.env.UPDATE_CATALOG_BASELINE) {
    writeFileSync(BASELINE, `${JSON.stringify(missing, null, 2)}\n`);
  }
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, string[]>;

  for (const locale of Object.keys(CATALOGS)) {
    it(`${locale} has every English key that is not in the baseline`, () => {
      const known = new Set(baseline[locale] ?? []);
      const added = missing[locale]!.filter((key) => !known.has(key));
      if (added.length > 0) {
        throw new Error(
          [
            `These keys are in the English catalog (messages/en.ts) but not in messages/${locale}.ts:`,
            ...added.map((key) => `  ${key}`),
            '',
            `To fix: add the same keys, with the same {placeholders}, to messages/${locale}.ts.`,
            'Not fluent in that language? A plain, careful translation is fine, and native speakers',
            'review them later. You can also ask for help in the pull request ("please add the',
            `${locale} text for these keys") and a maintainer will write it. See CONTRIBUTING-TRANSLATIONS.md.`,
          ].join('\n'),
        );
      }
    });

    it(`${locale} baseline lists only keys that are still missing`, () => {
      const still = new Set(missing[locale]);
      const done = (baseline[locale] ?? []).filter((key) => !still.has(key));
      if (done.length > 0) {
        throw new Error(
          [
            `These keys are now translated in ${locale}, so remove them from catalog-coverage.baseline.json:`,
            ...done.map((key) => `  ${key}`),
            '(or run the test once with UPDATE_CATALOG_BASELINE=1 to rewrite the file)',
          ].join('\n'),
        );
      }
    });
  }
});
