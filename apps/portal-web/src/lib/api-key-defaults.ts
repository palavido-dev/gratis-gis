// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Defaults for a new API key on Profile -> API keys. Read only starts
 * ticked: a script that only reads should never hold a key that can
 * write, and the help tells people to leave it ticked.
 */
export const NEW_API_KEY_DEFAULTS = {
  readOnly: true,
  expiryDays: 90 as number | null,
} as const;

/** Custom expiry bounds. Must match CreateApiKeyDto in portal-api. */
export const API_KEY_MIN_EXPIRY_DAYS = 1;
export const API_KEY_MAX_EXPIRY_DAYS = 730;

/**
 * Parse the text of the custom "days" box. Returns a whole number of
 * days in range, or null when the text is empty, fractional or out of
 * range (the form then shows an error instead of sending it).
 */
export function parseCustomExpiryDays(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= API_KEY_MIN_EXPIRY_DAYS && n <= API_KEY_MAX_EXPIRY_DAYS ? n : null;
}
