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
    { n: units.toLocaleString(locale), unit: unitWord(system === 'imperial' ? 'ft' : 'm', locale) },
    locale,
  );
}

const UNIT_KEYS = {
  ft: 'mapBook.pdf.unitFt',
  mi: 'mapBook.pdf.unitMi',
  m: 'mapBook.pdf.unitM',
  km: 'mapBook.pdf.unitKm',
} as const;

/** The unit as the book writes it: the same word on the scale line and on the scale bar. */
export function unitWord(unit: keyof typeof UNIT_KEYS, locale: SupportedLocale): string {
  return t(UNIT_KEYS[unit], undefined, locale);
}

/** "2,500 ft" for the scale bar, with the separators and the unit word of the language. */
export function scaleBarLabel(
  length: number,
  unit: keyof typeof UNIT_KEYS,
  locale: SupportedLocale,
): string {
  return `${length.toLocaleString(locale)} ${unitWord(unit, locale)}`;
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

type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * A sentence the server wrote, said in the language of the page. The server
 * sends a code and its numbers beside the English sentence; a code this page
 * does not know (a newer server, a sentence that has no code) shows the
 * English sentence as it came.
 */
export function serverSentence(
  coded: { code?: unknown; params?: unknown } | null | undefined,
  english: string | null,
  t: Translate,
  locale: SupportedLocale,
): string | null {
  const code = typeof coded?.code === 'string' ? coded.code : null;
  if (!code || !/^[A-Za-z]+$/.test(code)) return english;
  const raw =
    coded?.params && typeof coded.params === 'object'
      ? (coded.params as Record<string, unknown>)
      : {};
  const params: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number') params[k] = v.toLocaleString(locale);
    else if (typeof v === 'string') params[k] = v;
  }
  const part = typeof raw.part === 'string' ? raw.part : 'page';
  const where = ['map', 'index', 'cover', 'overview', 'page'].includes(part) ? part : 'page';
  params.where = t(`mapBook.srv.where.${where}`, { n: typeof raw.n === 'number' ? raw.n : 0 });
  const key = `mapBook.srv.${code}`;
  const said = t(key, params);
  // t() gives the key back when the catalog has no such sentence.
  return said === key ? english : said;
}
