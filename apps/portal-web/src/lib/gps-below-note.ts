// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Translator } from '@/lib/i18n';

/**
 * The note shown on a feature captured below the GPS requirement, with
 * the recorded accuracy in the person's number format when there is
 * one (8.2 in English, 8,2 in German).
 */
export function gpsBelowRequirementNote(
  t: Translator,
  locale: string,
  accuracyM: unknown,
): string {
  const n = typeof accuracyM === 'number' ? accuracyM : Number(accuracyM);
  if (accuracyM === null || accuracyM === undefined || accuracyM === '' || !Number.isFinite(n)) {
    return t('fieldRuntime.gpsBelowRequirementNoAccuracy');
  }
  const accuracy = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n);
  return t('fieldRuntime.gpsBelowRequirement', { accuracy });
}

/** The flag as the field app reads it from a feature's properties. */
export function isBelowGpsRequirement(value: unknown): boolean {
  return value === true || value === 'true';
}
