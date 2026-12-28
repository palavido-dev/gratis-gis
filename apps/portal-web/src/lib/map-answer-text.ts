// SPDX-License-Identifier: AGPL-3.0-or-later
import { describeMapAnswer, type MapPhraseLabels } from '@gratis-gis/form-schema';

import { t } from './i18n';
import { DEFAULT_LOCALE, type SupportedLocale } from './i18n/locales';
import { profileUnitSystem } from './profile-units';

const KEYS: ReadonlyArray<keyof MapPhraseLabels> = [
  'path',
  'pathNoSize',
  'area',
  'areaNoSize',
  'route',
  'buffer',
  'feature',
  'featureGone',
];

/** The phrase words in the portal's language (the catalog's `mapAnswer` section; `{n}` and `{size}` stay for the filler). */
export function mapPhraseLabels(locale: SupportedLocale = DEFAULT_LOCALE): MapPhraseLabels {
  const out = {} as MapPhraseLabels;
  for (const k of KEYS) out[k] = t(`mapAnswer.${k}`, undefined, locale);
  return out;
}

/**
 * A map answer as a short phrase in the reader's language and digits, with units from their saved choice, else the
 * browser's region (not the portal language: English does not mean US). Rows are fetched in the browser, so no
 * server-rendered text reaches this; if one ever does it reads metric until the browser takes over, or null when the value is not a map answer.
 */
export function mapAnswerText(value: unknown, type?: string, locale: SupportedLocale = DEFAULT_LOCALE): string | null {
  return describeMapAnswer(value, type, {
    labels: mapPhraseLabels(locale),
    system: profileUnitSystem(),
    locale,
  });
}
