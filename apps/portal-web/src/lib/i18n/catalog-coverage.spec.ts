// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Every key in the English catalog must exist in de, es, fr and pt-BR (#1898).
 *
 * The non-English catalogs are `Partial`, so the type check never notices a
 * key that only English has, and the screen shows English text in that
 * language. This compares the key lists.
 */
import { de } from './messages/de';
import { en } from './messages/en';
import { es } from './messages/es';
import { fr } from './messages/fr';
import { ptBR } from './messages/pt-BR';

function flatten(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    child && typeof child === 'object' ? flatten(child, `${prefix}${key}.`) : [`${prefix}${key}`],
  );
}

const CATALOGS: Record<string, unknown> = { de, es, fr, 'pt-BR': ptBR };

describe('catalog coverage', () => {
  const english = flatten(en);

  for (const [locale, catalog] of Object.entries(CATALOGS)) {
    it(`${locale} has every key the English catalog has`, () => {
      const have = new Set(flatten(catalog));
      const missing = english.filter((key) => !have.has(key));
      if (missing.length > 0) {
        throw new Error(
          [
            `These keys are in the English catalog (messages/en.ts) but not in messages/${locale}.ts:`,
            ...missing.map((key) => `  ${key}`),
            '',
            `To fix: add the same keys, with the same {placeholders}, to messages/${locale}.ts.`,
            'Not fluent in that language? A plain, careful translation is fine, and native speakers',
            'review them later. You can also ask for help in the pull request ("please add the',
            `${locale} text for these keys") and a maintainer will write it. See CONTRIBUTING-TRANSLATIONS.md.`,
          ].join('\n'),
        );
      }
    });
  }
});
