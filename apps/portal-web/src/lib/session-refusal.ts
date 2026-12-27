// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Reasons the API turns away a whole session, as its 401 `code`. Each has
 * a plain-words page at /session-refused. `invalid_org_role` and
 * `org_mismatch` have pages of their own and are not listed here.
 */
export const REFUSAL_CODES = [
  'provider_required',
  'emergency_address',
  'account_disabled',
  'account_deleted',
  'org_unavailable',
  'not_attached',
] as const;

export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** The page address for a refused session, from the API's 401 body, or null for any other 401. */
export function refusalPath(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const { code, provider } = body as { code?: unknown; provider?: unknown };
  if (typeof code !== 'string' || !(REFUSAL_CODES as readonly string[]).includes(code)) return null;
  const alias = typeof provider === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(provider) ? provider : null;
  return `/session-refused?code=${code}${alias ? `&provider=${alias}` : ''}`;
}
