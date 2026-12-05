// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n';
import type { SupportedLocale } from './i18n/locales';

const LOCALES_UNDER_TEST: SupportedLocale[] = ['en', 'de', 'es', 'fr', 'pt-BR'];
import { gpsBelowRequirementNote, isBelowGpsRequirement } from './gps-below-note';

describe('gpsBelowRequirementNote', () => {
  for (const locale of LOCALES_UNDER_TEST) {
    it(`renders plain text in ${locale}, with and without an accuracy`, () => {
      const tt = (key: string, params?: Record<string, string | number>) => t(key, params, locale);
      for (const acc of [8.24, null, undefined, 'x']) {
        const out = gpsBelowRequirementNote(tt, locale, acc);
        expect(out).not.toMatch(/[{}]/);
        expect(out).not.toMatch(/select/);
        expect(out.length).toBeGreaterThan(10);
      }
      expect(gpsBelowRequirementNote(tt, locale, 8.24)).toMatch(/8[.,]2/);
    });
  }

  it('uses the decimal comma in German', () => {
    const tt = (key: string, params?: Record<string, string | number>) => t(key, params, 'de');
    expect(gpsBelowRequirementNote(tt, 'de', 8.24)).toContain('8,2');
  });

  it('reads the flag as a boolean or as text', () => {
    expect(isBelowGpsRequirement(true)).toBe(true);
    expect(isBelowGpsRequirement('true')).toBe(true);
    expect(isBelowGpsRequirement(false)).toBe(false);
    expect(isBelowGpsRequirement(undefined)).toBe(false);
  });
});
