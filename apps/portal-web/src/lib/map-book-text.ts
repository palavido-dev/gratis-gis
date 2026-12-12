// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n';
import type { SupportedLocale } from './i18n/locales';

export type ScaleSystem = 'imperial' | 'metric';

/** "1 inch = 400 ft", "1 cm = 50 m", in the language of the book. */
export function scaleLabelText(
  system: ScaleSystem,
  units: number,
  locale: SupportedLocale,
): string {
  return t(
    system === 'imperial' ? 'mapBook.scaleImperial' : 'mapBook.scaleMetric',
    { n: units.toLocaleString(locale) },
    locale,
  );
}

/** "1:4,800" with the separators of the language. */
export function ratioText(scaleDen: number, locale: SupportedLocale): string {
  return `1:${scaleDen.toLocaleString(locale)}`;
}

/** The scale as printed on a page: the label and the ratio when the scale is one of the list. */
export function pageScaleLabel(
  system: ScaleSystem,
  units: number | null,
  scaleDen: number,
  locale: SupportedLocale,
): string {
  const ratio = ratioText(scaleDen, locale);
  return units === null ? ratio : `${scaleLabelText(system, units, locale)} (${ratio})`;
}

/** Only the languages the portal has; anything else prints in English. */
export function bookLocale(value: unknown): SupportedLocale {
  return value === 'de' || value === 'es' || value === 'fr' || value === 'pt-BR' ? value : 'en';
}
