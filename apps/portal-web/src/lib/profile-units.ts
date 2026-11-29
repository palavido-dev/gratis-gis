// SPDX-License-Identifier: AGPL-3.0-or-later
import { systemForLocale, type MeasureSystem } from '@gratis-gis/shared-types';

/** localStorage key the unit pickers write the user's own choice to. */
export const PROFILE_UNITS_KEY = 'gg-profile-units';

/** The browser's preferred language, or undefined on the server. */
export function browserLocale(): string | undefined {
  if (typeof navigator === 'undefined') return undefined;
  return navigator.languages?.[0] ?? navigator.language ?? undefined;
}

/**
 * Metric or imperial for this user. A saved choice wins. With none, it
 * follows the locale (the portal's, when the caller has it; else the
 * browser's): imperial for en-US and the few other imperial regions,
 * metric everywhere else (#859). Safe where storage is blocked.
 */
export function profileUnitSystem(locale?: string): MeasureSystem {
  try {
    const saved = window.localStorage.getItem(PROFILE_UNITS_KEY);
    if (saved === 'metric' || saved === 'imperial') return saved;
  } catch {
    /* storage blocked: fall through to the locale */
  }
  return systemForLocale(locale ?? browserLocale());
}
